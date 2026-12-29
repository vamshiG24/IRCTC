const { notificationEvent } = require('../../shared/notifications');

// Turns "email this user about their booking" jobs into notification events. Bookings store
// only a user ID, so the email address is looked up at the last moment.
function createNotifications({ prisma, config, fetcher = fetch, now = () => new Date() }) {
  // Asks the user service for the email address. Returns null when the account is gone, and
  // throws for any other problem so the job is retried.
  async function findEmail(userId) {
    const response = await fetcher(`${config.userServiceUrl}/internal/users/${userId}/contact`, {
      headers: { 'X-Gateway-Key': config.gatewaySharedSecret },
      signal: AbortSignal.timeout(3000),
    });

    const contact = await response.json();
    if (response.status === 404 && contact.error?.code === 'USER_NOT_FOUND') return null;
    if (!response.ok || typeof contact.email !== 'string') {
      throw new Error('Contact lookup failed');
    }

    return contact.email;
  }

  // Marks a job as finished so it is not picked up again.
  async function completeJob(db, job) {
    await db.bookingNotificationJob.update({
      where: { id: job.id },
      data: { completedAt: now() },
    });
  }

  // Saves the email event in the outbox. The dedupe key allows one email of each type per
  // booking, even if the job runs twice.
  async function queueEmail(db, job, email) {
    const dedupeKey = job.booking_id + ':' + job.type;
    const event = notificationEvent(job.type, { ...job.payload, email }, job.id);
    await db.bookingOutboxEvent.upsert({
      where: { dedupeKey },
      create: { id: job.id, bookingId: job.booking_id, dedupeKey, payload: event },
      update: {},
    });
  }

  // Handles one waiting job, or schedules another try in five seconds.
  async function processNext(db) {
    const [job] = await db.$queryRaw`
      SELECT * FROM booking_notification_jobs
      WHERE completed_at IS NULL AND next_attempt_at <= ${now()}
      ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;

    if (!job) return;
    try {
      const email = await findEmail(job.user_id);
      // No account means the email can never be sent, so the job simply ends.
      if (email !== null) await queueEmail(db, job, email);
      await completeJob(db, job);
    } catch {
      await db.bookingNotificationJob.update({
        where: { id: job.id },
        data: { attempts: { increment: 1 }, nextAttemptAt: new Date(+now() + 5000) },
      });
    }
  }

  // Called once per second by the booking runtime.
  async function run() {
    await prisma.$transaction(processNext, { timeout: 10000 });
  }

  return { run };
}

module.exports = { createNotifications };
