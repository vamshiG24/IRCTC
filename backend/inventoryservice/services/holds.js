const { z } = require('zod');
const { Prisma } = require('@prisma/client');
const { createHash } = require('node:crypto');
const { sharedCatalogLock } = require('./catalog');
const { recordAvailability } = require('./outbox');
const { fail } = require('./availability');

// What Booking must send to hold seats.
const input = z
  .object({
    userId: z.uuid(),
    runId: z.uuid(),
    fromSequence: z.number().int().min(1).max(199),
    toSequence: z.number().int().min(2).max(200),
    classCode: z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']),
    quantity: z.number().int().min(1).max(6),
    deadlineAt: z.iso.datetime({ offset: true }),
    requestedSeatIds: z
      .array(z.uuid().transform((id) => id.toLowerCase()))
      .min(1)
      .max(6)
      .optional(),
  })
  .strict()
  .refine((value) => value.toSequence > value.fromSequence)
  .refine(
    (value) =>
      !value.requestedSeatIds ||
      (value.requestedSeatIds.length === value.quantity &&
        new Set(value.requestedSeatIds).size === value.quantity),
    'Select one distinct seat per passenger',
  );

const owner = z.object({ userId: z.uuid() }).strict();

const TRANSACTION_OPTIONS = { timeout: 30000, maxWait: 10000 };

// Picks the fields of a hold that Booking needs.
const publicHold = (hold) => ({
  holdId: hold.bookingId,
  status: hold.status,
  expiresAt: hold.expiresAt,
  snapshot: hold.snapshot,
});

// Finds the boarding and destination stops and checks that passengers can use them.
async function loadJourneyStops(db, runId, fromSequence, toSequence) {
  const stops = await db.runStop.findMany({
    where: { runId, sequence: { in: [fromSequence, toSequence] } },
    orderBy: { sequence: 'asc' },
  });

  if (stops.length !== 2 || !stops[0].departureAt || !stops[1].arrivalAt) {
    throw fail('Invalid journey segment', 400);
  }

  return stops;
}

// True while a catalogue change for this run is still waiting to be applied.
async function hasPendingUpdate(db, run) {
  const job = await db.inventoryJob.findUnique({
    where: { scheduleId_originDate: { scheduleId: run.scheduleId, originDate: run.originDate } },
  });

  return Boolean(job);
}

// Quick look without any lock: is a chosen seat already booked or on hold for this journey?
// It answers false when the run is closed or changing, so the full check explains those cases.
async function chosenSeatTaken(db, request, currentTime) {
  if (!request.requestedSeatIds) return false;
  const seatIds = request.requestedSeatIds.map((id) => Prisma.sql`${id}::uuid`);

  const taken = await db.$queryRaw`
    SELECT 1 AS taken
    FROM seat_allocations a
    JOIN train_runs r ON r.id=a.run_id
    WHERE a.run_id=${request.runId}::uuid AND a.seat_id IN (${Prisma.join(seatIds)})
      AND (a.status='BOOKED' OR (a.status='HELD' AND a.expires_at>${currentTime}))
      AND a.from_sequence<${request.toSequence} AND a.to_sequence>${request.fromSequence}
      AND r.status='OPEN'
      AND NOT EXISTS(
        SELECT 1 FROM inventory_jobs j
        WHERE j.schedule_id=r.schedule_id AND j.origin_date=r.origin_date)
    LIMIT 1`;

  return taken.length > 0;
}

// Finds and locks free seats for the journey. A seat is taken only if another journey overlaps,
// so one seat can be sold A->B and again B->C. SKIP LOCKED passes over seats being taken now.
async function findFreeSeats(db, runId, request) {
  const onlyChosenSeats = request.requestedSeatIds
    ? Prisma.sql`AND s.id IN (${Prisma.join(request.requestedSeatIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty;

  const seats = await db.$queryRaw`
    SELECT s.id,s.coach_code,s.seat_number,s.seat_type
    FROM seat_inventory s
    JOIN run_coaches c ON c.run_id=s.run_id AND c.coach_code=s.coach_code
    WHERE s.run_id=${runId}::uuid AND s.is_bookable AND c.class_code=${request.classCode}
      ${onlyChosenSeats}
      AND NOT EXISTS(
        SELECT 1 FROM seat_allocations a
        WHERE a.seat_id=s.id AND a.status IN ('HELD','BOOKED')
          AND a.from_sequence<${request.toSequence} AND a.to_sequence>${request.fromSequence})
    ORDER BY c.position,s.seat_number,s.id
    LIMIT ${request.quantity} FOR UPDATE OF s SKIP LOCKED`;

  // Keep the customer's order, so each passenger gets the seat picked for them.
  if (request.requestedSeatIds && seats.length === request.quantity) {
    const seatById = new Map(seats.map((seat) => [seat.id, seat]));
    return request.requestedSeatIds.map((id) => seatById.get(id));
  }

  return seats;
}

// Returns the first answer when a request is repeated. The same booking ID with different details
// is an error.
function repeatAnswer(known, request, requestHash) {
  const sameRequest = !known.requestHash || known.requestHash === requestHash;
  if (known.userId !== request.userId || !sameRequest) {
    throw fail('Hold request identity conflict', 409);
  }

  return publicHold(known);
}

// Explains why seats could not be held.
function rejectionReason(run, request, deadlinePassed) {
  if (run.status !== 'OPEN') return 'RUN_UNAVAILABLE';
  if (deadlinePassed) return 'HOLD_DEADLINE';
  return request.requestedSeatIds ? 'SELECTED_SEATS_UNAVAILABLE' : 'SEATS_UNAVAILABLE';
}

// Copies the journey and seat details, so a ticket stays the same if the timetable changes later.
function buildSnapshot(run, request, [boarding, destination], seats) {
  return {
    runId: run.id,
    scheduleId: run.scheduleId,
    originDate: run.originDate.toISOString().slice(0, 10),
    trainNumber: run.trainNumber,
    classCode: request.classCode,
    fromSequence: request.fromSequence,
    toSequence: request.toSequence,
    boardingAt: boarding.departureAt.toISOString(),
    arrivalAt: destination.arrivalAt.toISOString(),
    fromCode: boarding.code,
    toCode: destination.code,
    distanceMeters: destination.distanceMeters - boarding.distanceMeters,
    seats: seats.map((seat, index) => ({
      seatId: seat.id,
      coachCode: seat.coach_code,
      seatNumber: seat.seat_number,
      seatType: seat.seat_type,
      passengerIndex: index,
    })),
  };
}

// Creates the seat hold operations used by the booking saga: hold, confirm and release.
//
// Three layers stop double booking: locks make requests take turns, the query above skips taken
// seats, and a PostgreSQL exclusion constraint refuses overlapping bookings even if code is wrong.
// A quick check before the locks only makes "already taken" answers fast. It never gives a seat.
function createHoldService({ prisma, holdSeconds = 300, now = () => new Date() }) {
  // Waits for timetable updates, then for other requests about the same booking. Bookings on
  // different trains do not wait for each other here; lockRun makes one train take turns.
  async function lockBooking(db, bookingId) {
    await sharedCatalogLock(db);
    await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${bookingId},0))`;
  }

  // The hold ends at the earliest of: its time limit, the booking deadline, or departure.
  function holdExpiry(request, boarding) {
    return new Date(
      Math.min(+now() + holdSeconds * 1000, Date.parse(request.deadlineAt), +boarding.departureAt),
    );
  }

  // Refuses a request for a taken seat without waiting for the locks, so a rush for one seat does
  // not fill the queue. Returns null when the full check must decide.
  async function rejectIfTaken(db, id, request, requestHash) {
    if (!(await chosenSeatTaken(db, request, now()))) return null;
    const stops = await loadJourneyStops(
      db,
      request.runId,
      request.fromSequence,
      request.toSequence,
    );

    if (holdExpiry(request, stops[0]) <= now()) return null;

    // Only try this booking's lock. If another request has it, the full check waits its turn.
    const [{ locked }] = await db.$queryRaw`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${id},0)) AS locked`;
    if (!locked) return null;

    const known = await db.inventoryHold.findUnique({ where: { bookingId: id } });
    if (known) return repeatAnswer(known, request, requestHash);

    const rejected = await db.inventoryHold.create({
      data: {
        bookingId: id,
        userId: request.userId,
        runId: request.runId,
        requestHash,
        status: 'REJECTED',
        snapshot: { reason: 'SELECTED_SEATS_UNAVAILABLE' },
      },
    });

    return publicHold(rejected);
  }

  // Locks one train run until the transaction ends and returns its latest data.
  async function lockRun(db, id) {
    await db.$queryRaw`SELECT id FROM train_runs WHERE id=${id}::uuid FOR UPDATE`;
    return db.trainRun.findUnique({ where: { id } });
  }

  // Frees seats whose hold time has run out. Returns whether anything changed.
  async function expireOldHolds(db, runId) {
    const outOfTime = { runId, status: 'HELD', expiresAt: { lte: now() } };

    const due = await db.seatAllocation.findMany({
      where: outOfTime,
      select: { bookingId: true },
    });

    if (!due.length) return false;
    await db.seatAllocation.updateMany({ where: outOfTime, data: { status: 'EXPIRED' } });
    await db.inventoryHold.updateMany({
      where: { bookingId: { in: due.map((row) => row.bookingId).filter(Boolean) }, status: 'HELD' },
      data: { status: 'EXPIRED' },
    });
    return true;
  }

  // Raises the run's revision and queues new seat counts for Search.
  async function publishSeatChange(db, runId, reason) {
    const run = await db.trainRun.update({
      where: { id: runId },
      data: { revision: { increment: 1 } },
    });

    await recordAvailability(db, run, reason, now());
  }

  // Changes the status of a hold.
  function setHoldStatus(db, bookingId, status) {
    return db.inventoryHold.update({ where: { bookingId }, data: { status } });
  }

  // Holds every requested seat or none. Repeating a request returns the first answer.
  async function create(id, body) {
    z.uuid().parse(id);
    const request = input.parse(body);
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');

    return prisma.$transaction(async (db) => {
      const quickAnswer = await rejectIfTaken(db, id, request, requestHash);
      if (quickAnswer) return quickAnswer;

      await lockBooking(db, id);
      const known = await db.inventoryHold.findUnique({ where: { bookingId: id } });
      if (known) return repeatAnswer(known, request, requestHash);

      const run = await lockRun(db, request.runId);
      if (!run) throw fail('Train run not found', 404);
      const stops = await loadJourneyStops(db, run.id, request.fromSequence, request.toSequence);
      if (await hasPendingUpdate(db, run)) throw fail('Inventory update pending', 503);

      const expiresAt = holdExpiry(request, stops[0]);
      const expired = await expireOldHolds(db, run.id);
      const canHold = run.status === 'OPEN' && expiresAt > now();
      const seats = canHold ? await findFreeSeats(db, run.id, request) : [];
      const holdData = { bookingId: id, userId: request.userId, runId: run.id, requestHash };

      if (seats.length !== request.quantity) {
        const reason = rejectionReason(run, request, expiresAt <= now());

        const rejected = await db.inventoryHold.create({
          data: { ...holdData, status: 'REJECTED', snapshot: { reason } },
        });

        if (expired) await publishSeatChange(db, run.id, 'HOLDS_EXPIRED');
        return publicHold(rejected);
      }

      const snapshot = buildSnapshot(run, request, stops, seats);

      const hold = await db.inventoryHold.create({
        data: { ...holdData, status: 'HELD', expiresAt, snapshot },
      });

      await db.seatAllocation.createMany({
        data: seats.map((seat) => ({
          runId: run.id,
          seatId: seat.id,
          fromSequence: request.fromSequence,
          toSequence: request.toSequence,
          userId: request.userId,
          bookingId: id,
          status: 'HELD',
          expiresAt,
        })),
      });
      await publishSeatChange(db, run.id, 'SEATS_HELD');
      return publicHold(hold);
    }, TRANSACTION_OPTIONS);
  }

  // Locks a booking's hold and its run after checking the owner. The hold is null if missing.
  async function lockOwnedHold(db, id, userId) {
    await lockBooking(db, id);
    const found = await db.inventoryHold.findUnique({ where: { bookingId: id } });
    if (!found) return { hold: null, run: null };
    if (found.userId !== userId) throw fail('Hold owner conflict', 409);
    if (!found.runId) return { hold: found, run: null };

    // Read the hold again: it may have expired while this request waited for the run.
    const run = await lockRun(db, found.runId);
    const hold = await db.inventoryHold.findUnique({ where: { bookingId: id } });
    return { hold, run };
  }

  // Turns a hold into a booking after payment. Repeating it is safe.
  async function confirm(id, body) {
    z.uuid().parse(id);
    const { userId } = owner.parse(body);
    return prisma.$transaction(async (db) => {
      const { hold, run } = await lockOwnedHold(db, id, userId);
      if (!hold) throw fail('Hold not found', 404);

      const unavailable = { ...publicHold(hold), status: 'RUN_UNAVAILABLE' };
      if (hold.status === 'CONFIRMED') {
        return run.status === 'OPEN' ? publicHold(hold) : unavailable;
      }

      if (hold.status !== 'HELD') return publicHold(hold);

      if (hold.expiresAt <= now()) {
        await db.seatAllocation.updateMany({
          where: { bookingId: id, status: 'HELD' },
          data: { status: 'EXPIRED' },
        });

        const expired = await setHoldStatus(db, id, 'EXPIRED');
        await publishSeatChange(db, run.id, 'HOLDS_EXPIRED');
        return publicHold(expired);
      }

      if (run.status !== 'OPEN' || (await hasPendingUpdate(db, run))) return unavailable;

      const booked = await db.seatAllocation.updateMany({
        where: { bookingId: id, status: 'HELD', expiresAt: { gt: now() } },
        data: { status: 'BOOKED', expiresAt: null },
      });

      // Every passenger needs a seat. Throwing here undoes the whole transaction.
      if (booked.count !== hold.snapshot.seats.length) throw fail('Hold allocation conflict', 409);
      const confirmed = await setHoldStatus(db, id, 'CONFIRMED');
      await publishSeatChange(db, run.id, 'SEATS_BOOKED');
      return publicHold(confirmed);
    }, TRANSACTION_OPTIONS);
  }

  // Gives the seats back. Repeating it is safe.
  async function release(id, body) {
    z.uuid().parse(id);
    const { userId } = owner.parse(body);
    return prisma.$transaction(async (db) => {
      const { hold, run } = await lockOwnedHold(db, id, userId);
      if (!hold) {
        // A release can arrive before its hold. Saving it stops the late hold from taking seats.
        return publicHold(
          await db.inventoryHold.create({ data: { bookingId: id, userId, status: 'RELEASED' } }),
        );
      }

      const freed = await db.seatAllocation.updateMany({
        where: { bookingId: id, status: { in: ['HELD', 'BOOKED'] } },
        data: { status: 'RELEASED' },
      });

      const released = await setHoldStatus(db, id, 'RELEASED');
      if (freed.count) await publishSeatChange(db, run.id, 'SEATS_RELEASED');
      return publicHold(released);
    }, TRANSACTION_OPTIONS);
  }

  // Returns a hold to its owner.
  async function get(id, userId) {
    z.uuid().parse(id);
    z.uuid().parse(userId);
    const hold = await prisma.inventoryHold.findUnique({ where: { bookingId: id } });
    if (!hold || hold.userId !== userId) throw fail('Hold not found', 404);
    return publicHold(hold);
  }

  return { create, get, confirm, release };
}

module.exports = { createHoldService };
