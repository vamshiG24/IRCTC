const { z } = require('zod');
const { sharedCatalogLock } = require('./catalog');
const { fail } = require('./availability');
const { recordAvailability } = require('./outbox');
const { repeatUntilIdle } = require('../../shared/polling');

const cancelBody = z
  .object({
    expectedRevision: z.number().int().positive(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

// Cancels train runs and releases holds that were not paid in time.
function createRunService({ prisma, now = () => new Date() }) {
  // Cancels a whole train run. The revision check rejects an admin working from an old page,
  // and the event tells the booking service to refund the passengers.
  async function cancel(id, input, actor) {
    z.uuid().parse(id);
    const body = cancelBody.parse(input);
    return prisma.$transaction(async (db) => {
      await sharedCatalogLock(db);

      const [locked] =
        await db.$queryRaw`SELECT id FROM train_runs WHERE id=${id}::uuid FOR UPDATE`;

      if (!locked) throw fail('Train run not found', 404);
      const current = await db.trainRun.findUnique({ where: { id } });
      if (current.revision !== body.expectedRevision) {
        throw fail('Revision conflict; fetch the latest train run', 409);
      }

      if (current.status === 'CANCELLED') return { data: current, meta: { unchanged: true } };
      if (current.departureAt <= now()) {
        throw fail('Only runs that have not departed can be cancelled here', 409);
      }

      const run = await db.trainRun.update({
        where: { id },
        data: { status: 'CANCELLED', revision: { increment: 1 } },
      });

      await db.inventoryAuditLog.create({
        data: {
          runId: id,
          actorUserId: actor.userId,
          requestId: actor.requestId || null,
          reason: body.reason,
          revision: run.revision,
        },
      });
      const event = await recordAvailability(db, run, 'CANCELLED', now());
      return { data: run, meta: { eventId: event.id } };
    });
  }

  // Releases the expired holds of one run. Returns false when no hold has expired.
  async function expireNextRun(db) {
    await sharedCatalogLock(db);

    const due = await db.seatAllocation.findFirst({
      where: { status: 'HELD', expiresAt: { lte: now() } },
      orderBy: { expiresAt: 'asc' },
    });

    if (!due) return false;
    await db.$queryRaw`SELECT id FROM train_runs WHERE id=${due.runId}::uuid FOR UPDATE`;

    const expired = await db.seatAllocation.findMany({
      where: { runId: due.runId, status: 'HELD', expiresAt: { lte: now() } },
      select: { bookingId: true },
    });
    const changed = await db.seatAllocation.updateMany({
      where: { runId: due.runId, status: 'HELD', expiresAt: { lte: now() } },
      data: { status: 'EXPIRED' },
    });

    await db.inventoryHold.updateMany({
      where: {
        bookingId: { in: expired.map((row) => row.bookingId).filter(Boolean) },
        status: 'HELD',
      },
      data: { status: 'EXPIRED' },
    });
    if (changed.count) {
      const run = await db.trainRun.update({
        where: { id: due.runId },
        data: { revision: { increment: 1 } },
      });

      await recordAvailability(db, run, 'HOLDS_EXPIRED', now());
    }

    return true;
  }

  // Releases expired holds for up to `limit` runs, one transaction per run.
  function expire({ limit = 20 } = {}) {
    return repeatUntilIdle(() => prisma.$transaction(expireNextRun), limit);
  }

  return { cancel, expire };
}

module.exports = { createRunService };
