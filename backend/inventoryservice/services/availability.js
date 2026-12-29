const { z } = require('zod');
const { date } = require('./catalogValidation');
const { dbDate, isoDate } = require('./calendar');
const classes = z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']);

// A seat belongs to part of a route, not the whole train. The same seat can be sold from
// stop 1 to 3 and again from stop 3 to 6, so every question here includes a segment.
const segment = {
  fromSequence: z.coerce.number().int().min(1).max(200),
  toSequence: z.coerce.number().int().min(2).max(200),
  classCode: classes.optional(),
};

const journey = { scheduleId: z.uuid(), originDate: date, ...segment };

// Builds a query schema that rejects unknown fields and journeys that go backwards.
function segmentSchema(fields) {
  return z
    .object(fields)
    .strict()
    .refine(
      (value) => value.fromSequence < value.toSequence,
      'Destination must follow boarding stop',
    );
}

const query = segmentSchema(journey);
const runQuery = segmentSchema(segment);
const seatMapQuery = segmentSchema({ ...journey, classCode: classes });

// Creates an error with an HTTP status, which the error handler sends to the client.
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

// Counts seats per class for one segment. Two journeys overlap when each starts before the
// other ends. Expired holds no longer count.
async function counts(db, runId, from, to, now, classCode) {
  return db.$queryRawUnsafe(
    `SELECT c.class_code AS "classCode", count(DISTINCT s.id)::int AS total,
  count(DISTINCT s.id) FILTER(WHERE a.status='HELD')::int AS locked,
  count(DISTINCT s.id) FILTER(WHERE a.status='BOOKED')::int AS booked,
  count(DISTINCT s.id) FILTER(WHERE a.id IS NOT NULL)::int AS occupied,
  (count(DISTINCT s.id)-count(DISTINCT s.id) FILTER(WHERE a.id IS NOT NULL))::int AS available
  FROM seat_inventory s JOIN run_coaches c ON c.run_id=s.run_id AND c.coach_code=s.coach_code
  LEFT JOIN seat_allocations a ON a.run_id=s.run_id AND a.seat_id=s.id
    AND a.from_sequence < $3 AND a.to_sequence > $2
    AND (a.status='BOOKED' OR (a.status='HELD' AND a.expires_at > $4))
  WHERE s.run_id=$1::uuid AND s.is_bookable AND ($5::text IS NULL OR c.class_code=$5)
  GROUP BY c.class_code ORDER BY c.class_code`,
    runId,
    from,
    to,
    now,
    classCode || null,
  );
}

// Finds the row for one schedule on one date.
function runKey(scheduleId, originDate) {
  return { scheduleId_originDate: { scheduleId, originDate } };
}

// Reports whether a run is still being built or updated.
async function hasPendingJob(db, scheduleId, originDate) {
  const job = await db.inventoryJob.findUnique({ where: runKey(scheduleId, originDate) });
  return Boolean(job);
}

// Builds the availability answer for one run and segment.
async function response(db, run, input, now) {
  // Counts from a run that is about to change would be wrong, so ask the client to retry.
  if (await hasPendingJob(db, run.scheduleId, run.originDate)) {
    throw fail('Inventory catalogue update pending; retry shortly', 503);
  }

  const { fromSequence, toSequence, classCode } = input;

  const stops = await db.runStop.findMany({
    where: { runId: run.id, sequence: { in: [fromSequence, toSequence] } },
    orderBy: { sequence: 'asc' },
  });

  const [from, to] = stops;

  if (stops.length !== 2 || !from.departureAt || !to.arrivalAt) {
    throw fail('Invalid boarding or destination stop', 400);
  }

  // Sales close when the train leaves the passenger's boarding station.
  const saleOpen = run.status === 'OPEN' && from.departureAt > now;
  const rows = await counts(db, run.id, fromSequence, toSequence, now, classCode);

  return {
    data: {
      runId: run.id,
      scheduleId: run.scheduleId,
      originDate: isoDate(run.originDate),
      trainNumber: run.trainNumber,
      status: run.status,
      revision: run.revision,
      from: {
        sequence: from.sequence,
        code: from.code,
        name: from.name,
        departureAt: from.departureAt,
      },
      to: { sequence: to.sequence, code: to.code, name: to.name, arrivalAt: to.arrivalAt },
      saleOpen,
      asOf: now,
      classes: rows.map((row) => ({
        ...row,
        freeSeats: row.available,
        available: saleOpen ? row.available : 0,
      })),
    },
  };
}

// Groups the seats taken during a segment: seat ID -> set of 'BOOKED' and 'HELD'. One seat
// can have both, for example booked for stops 1-3 and held for stops 3-5.
async function loadOccupancy(db, runId, { fromSequence, toSequence }, at) {
  const allocations = await db.seatAllocation.findMany({
    where: {
      runId,
      fromSequence: { lt: toSequence },
      toSequence: { gt: fromSequence },
      OR: [{ status: 'BOOKED' }, { status: 'HELD', expiresAt: { gt: at } }],
    },
    select: { seatId: true, status: true },
  });

  const occupancy = new Map();
  for (const { seatId, status } of allocations) {
    if (!occupancy.has(seatId)) occupancy.set(seatId, new Set());
    occupancy.get(seatId).add(status);
  }

  return occupancy;
}

// Describes one seat for the seat map.
function seatView(seat, occupancy, saleOpen) {
  const booked = occupancy.get(seat.id)?.has('BOOKED') || false;
  const locked = occupancy.get(seat.id)?.has('HELD') || false;

  let status = 'AVAILABLE';
  if (!seat.isBookable) status = 'UNAVAILABLE';
  else if (booked) status = 'BOOKED';
  else if (locked) status = 'LOCKED';

  return {
    seatId: seat.id,
    seatNumber: seat.seatNumber,
    seatType: seat.seatType,
    status,
    booked,
    locked,
    selectable: saleOpen && status === 'AVAILABLE',
  };
}

// Sorts seat numbers the way people read them: 2 before 10.
function bySeatNumber(a, b) {
  return a.seatNumber.localeCompare(b.seatNumber, 'en', { numeric: true });
}

// Read-only questions about seats. The numbers here are advice: the seat hold checks again
// under a lock before anything is reserved.
function createAvailability({ prisma, now = () => new Date() }) {
  // Runs all queries of one answer against the same moment in time, so the counts and the
  // seat map cannot contradict each other.
  function readConsistently(work) {
    return prisma.$transaction(work, { isolationLevel: 'RepeatableRead' });
  }

  // Returns every coach and seat of one class, with each seat's state for this segment.
  async function seatMap(input) {
    const value = seatMapQuery.parse(input);
    const originDate = dbDate(value.originDate);
    return readConsistently(async (db) => {
      const run = await db.trainRun.findUnique({ where: runKey(value.scheduleId, originDate) });
      if (!run) {
        if (await hasPendingJob(db, value.scheduleId, originDate)) {
          throw fail('Inventory is being initialized; retry shortly', 503);
        }

        throw fail('No inventory for this journey date', 404);
      }

      const at = now();
      const result = await response(db, run, value, at);

      const coaches = await db.runCoach.findMany({
        where: { runId: run.id, classCode: value.classCode },
        orderBy: { position: 'asc' },
        include: {
          seats: { select: { id: true, seatNumber: true, seatType: true, isBookable: true } },
        },
      });

      const occupancy = await loadOccupancy(db, run.id, value, at);
      result.data.coaches = coaches.map((coach) => ({
        coachCode: coach.coachCode,
        position: coach.position,
        classCode: coach.classCode,
        seats: coach.seats
          .sort(bySeatNumber)
          .map((seat) => seatView(seat, occupancy, result.data.saleOpen)),
      }));
      return result;
    });
  }

  // Returns seat counts per class for a schedule and date.
  async function availability(input) {
    const value = query.parse(input);
    const originDate = dbDate(value.originDate);
    return readConsistently(async (db) => {
      const run = await db.trainRun.findUnique({ where: runKey(value.scheduleId, originDate) });
      if (run) return response(db, run, value, now());

      // Explain why there is no run: unknown schedule, still being built, or not running.
      const schedule = await db.catalogEntity.findUnique({
        where: { entityType_entityId: { entityType: 'SCHEDULE', entityId: value.scheduleId } },
      });

      if (!schedule) throw fail('Schedule not found', 404);
      if (await hasPendingJob(db, value.scheduleId, originDate)) {
        throw fail('Inventory is being initialized; retry shortly', 503);
      }

      throw fail(
        'No inventory for this origin date; check operating days and the inventory window',
        404,
      );
    });
  }

  // Returns the same counts when the caller already knows the run ID.
  async function byRun(id, input) {
    z.uuid().parse(id);
    const value = runQuery.parse(input);
    return readConsistently(async (db) => {
      const run = await db.trainRun.findUnique({ where: { id } });
      if (!run) throw fail('Train run not found', 404);
      return response(db, run, value, now());
    });
  }

  // Returns a run with its stops and coaches.
  async function details(id) {
    z.uuid().parse(id);

    const run = await prisma.trainRun.findUnique({
      where: { id },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        coaches: { orderBy: { position: 'asc' } },
      },
    });

    if (!run) throw fail('Train run not found', 404);
    return { data: { ...run, originDate: isoDate(run.originDate) } };
  }

  return { availability, byRun, details, seatMap };
}

module.exports = { createAvailability, counts, fail };
