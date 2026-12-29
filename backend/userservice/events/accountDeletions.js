const config = require('../config');
const prisma = require('../config/prisma');
const logger = require('../config/logger');

// The account and its cancellation request change together, so a bookingservice
// outage can delay the cancellations but never lose them.
async function deleteUserAndQueueCancellation(userId) {
  await prisma.$transaction(async (db) => {
    await db.user.delete({ where: { id: userId } });
    await db.pendingAccountDeletion.create({ data: { userId } });
  });
}

async function cancelBookings(userId, fetcher) {
  const response = await fetcher(`${config.bookingServiceUrl}/internal/users/${userId}/cancel-bookings`, {
    method: 'POST',
    headers: { 'X-Gateway-Key': config.gatewaySharedSecret || '' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Booking cancellation was not acknowledged');
}

async function processAccountDeletions({ limit = 20, userIds, fetcher = fetch } = {}) {
  const rows = await prisma.pendingAccountDeletion.findMany({
    where: { nextAttemptAt: { lte: new Date() }, ...(userIds ? { userId: { in: userIds } } : {}) },
    orderBy: { nextAttemptAt: 'asc' }, take: limit,
  });
  for (const row of rows) {
    try {
      // Safe to repeat: bookings already being cancelled are left unchanged.
      await cancelBookings(row.userId, fetcher);
      await prisma.pendingAccountDeletion.deleteMany({ where: { userId: row.userId } });
    } catch {
      const attempts = row.attempts + 1;
      await prisma.pendingAccountDeletion.updateMany({ where: { userId: row.userId }, data: {
        attempts, nextAttemptAt: new Date(Date.now() + Math.min(60000, 1000 * 2 ** Math.min(attempts, 6))),
      } });
      logger.warn('Booking cancellation for a deleted account will be retried', { attempts });
    }
  }
  return rows.length;
}

function startAccountDeletionWorker() {
  let stopped = false;
  let timer;
  let pending;
  function tick() {
    pending = processAccountDeletions().catch(() => {
      logger.error('Account deletion polling failed');
    }).finally(() => {
      if (!stopped) timer = setTimeout(tick, 1000);
    });
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}

module.exports = { deleteUserAndQueueCancellation, processAccountDeletions, startAccountDeletionWorker };
