const { randomUUID } = require('node:crypto');
const { isoDate } = require('./calendar');
const { buildMatrix, ENCODING } = require('../../shared/inventoryCounts');

// Builds one seat count event per travel class, covering every possible journey on the train.
// Search can then answer without calling this service.
async function snapshotsForRun(db, run, now = new Date()) {
  const stops = await db.runStop.findMany({
    where: { runId: run.id },
    orderBy: { sequence: 'asc' },
    select: { sequence: true, arrivalAt: true, departureAt: true },
  });
  const coaches = await db.runCoach.findMany({
    where: { runId: run.id },
    select: { classCode: true },
  });
  const seats = await db.seatInventory.findMany({
    where: { runId: run.id, isBookable: true },
    select: {
      coach: { select: { classCode: true } },
      allocations: {
        where: { OR: [{ status: 'BOOKED' }, { status: 'HELD', expiresAt: { gt: now } }] },
        select: { status: true, fromSequence: true, toSequence: true, expiresAt: true },
      },
    },
  });

  return [...new Set(coaches.map((coach) => coach.classCode))].sort().map((classCode) => {
    const rows = seats.filter((seat) => seat.coach.classCode === classCode);
    let validUntil = null;
    for (const seat of rows) {
      for (const allocation of seat.allocations) {
        if (allocation.status === 'HELD' && (!validUntil || allocation.expiresAt < validUntil)) {
          validUntil = allocation.expiresAt;
        }
      }
    }

    const data = {
      runId: run.id,
      scheduleId: run.scheduleId,
      originDate: isoDate(run.originDate),
      revision: run.revision,
      classCode,
      status: run.status,
      asOf: now.toISOString(),
      validUntil: validUntil?.toISOString() || null,
      stopCount: stops.length,
      total: rows.length,
      encoding: ENCODING,
      counts: buildMatrix(stops.length, rows),
      stops: stops.map((stop) => ({
        ...stop,
        arrivalAt: stop.arrivalAt?.toISOString() || null,
        departureAt: stop.departureAt?.toISOString() || null,
      })),
    };

    return {
      id: randomUUID(),
      version: 2,
      type: 'seat.availability.updated',
      occurredAt: data.asOf,
      aggregate: { type: 'TRAIN_RUN', id: run.id, version: run.revision },
      data,
    };
  });
}

module.exports = { snapshotsForRun };
