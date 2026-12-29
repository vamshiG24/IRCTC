const config = require('../config');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { nextRetryAt, startPolling } = require('../../shared/polling');

// The account and its cancellation request change together, so a bookingservice
// outage can delay the cancellations but never lose them.
async function deleteUserAndQueueCancellation(userId) {
  await prisma.$transaction(async (db) => {
    await db.user.delete({ where: { id: userId } });
    await db.pendingAccountDeletion.create({ data: { userId } });
  });
}

// Asks the booking service to cancel the bookings of a deleted user.
async function cancelBookings(userId, fetcher) {
  const response = await fetcher(
    `${config.bookingServiceUrl}/internal/users/${userId}/cancel-bookings`,
    {
      method: 'POST',
      headers: { 'X-Gateway-Key': config.gatewaySharedSecret || '' },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) throw new Error('Booking cancellation was not acknowledged');
}

// Handles waiting deletions. The request is saved together with the deletion, so it is not lost
// when the booking service is down.
async function processAccountDeletions({ limit = 20, userIds, fetcher = fetch } = {}) {
  const rows = await prisma.pendingAccountDeletion.findMany({
    where: { nextAttemptAt: { lte: new Date() }, ...(userIds ? { userId: { in: userIds } } : {}) },
    orderBy: { nextAttemptAt: 'asc' },
    take: limit,
  });

  for (const row of rows) {
    try {
      // Safe to repeat: bookings already being cancelled are left unchanged.
      await cancelBookings(row.userId, fetcher);
      await prisma.pendingAccountDeletion.deleteMany({ where: { userId: row.userId } });
    } catch {
      const attempts = row.attempts + 1;
      await prisma.pendingAccountDeletion.updateMany({
        where: { userId: row.userId },
        data: {
          attempts,
          nextAttemptAt: nextRetryAt(attempts),
        },
      });
      logger.warn('Booking cancellation for a deleted account will be retried', { attempts });
    }
  }

  return rows.length;
}

// Checks for waiting work every second. Returns a function that stops it.
function startAccountDeletionWorker() {
  return startPolling(processAccountDeletions, {
    // The loop tries again by itself; this only logs the failure.
    onError: () => logger.error('Account deletion polling failed'),
  });
}

module.exports = {
  deleteUserAndQueueCancellation,
  processAccountDeletions,
  startAccountDeletionWorker,
};
