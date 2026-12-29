const { nextRetryAt, repeatUntilIdle } = require('../../shared/polling');

// Second half of the outbox pattern. Booking changes save their events in the same database
// transaction; this publisher sends them to Kafka afterwards. An event is therefore never
// lost, and never sent for a change that was rolled back.
function createPublisher({ prisma, send, logger, now = () => new Date() }) {
  // Sends the oldest waiting event. An event waits until earlier events of the same booking
  // are sent, so the receiver sees them in order. SKIP LOCKED lets several workers share
  // the queue. Returns false when there is nothing to send.
  async function publishNext(db) {
    const [event] = await db.$queryRaw`
      SELECT e.* FROM booking_outbox_events e
      WHERE e.published_at IS NULL AND e.next_attempt_at <= ${now()}
        AND NOT EXISTS (
          SELECT 1 FROM booking_outbox_events p
          WHERE p.booking_id = e.booking_id AND p.sequence < e.sequence AND p.published_at IS NULL
        )
      ORDER BY e.sequence LIMIT 1 FOR UPDATE OF e SKIP LOCKED`;

    if (!event) return false;
    try {
      await send(event.payload, event.booking_id);
    } catch {
      const attempts = event.attempts + 1;
      const nextAttemptAt = nextRetryAt(attempts, { baseMs: 500, maxMs: 30000, now: +now() });
      await db.bookingOutboxEvent.update({
        where: { id: event.id },
        data: { attempts, nextAttemptAt },
      });
      logger.warn('Payment command publication will be retried', { eventId: event.id, attempts });
      return true;
    }

    await db.bookingOutboxEvent.update({ where: { id: event.id }, data: { publishedAt: now() } });
    return true;
  }

  // Sends up to `limit` waiting events, each in its own transaction.
  function run({ limit = 20 } = {}) {
    return repeatUntilIdle(() => prisma.$transaction(publishNext, { timeout: 25000 }), limit);
  }

  return { run };
}

module.exports = { createPublisher };
