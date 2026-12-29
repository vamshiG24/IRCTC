const { randomUUID } = require('node:crypto');
const { catalogLock, key } = require('./catalog');
const { departure, operating, isoDate } = require('./calendar');
const { recordAvailability } = require('./outbox');
const { nextRetryAt, repeatUntilIdle } = require('../../shared/polling');

// Turns published schedules into dated train runs with real seats. For example, "train 12627
// runs every Monday" becomes one run, with its own seats, for each coming Monday.

// Seats are inserted in batches, because one train can have thousands of them.
const SEAT_BATCH_SIZE = 1000;

// Combines a schedule with the newest train and station details. A station can be renamed or
// closed after the schedule was published, and new runs must reflect that.
async function snapshot(db, schedule) {
  const dependencies = await db.scheduleDependency.findMany({ where: { scheduleId: schedule.id } });
  const latest = new Map();
  for (const { dependencyType, dependencyId } of dependencies) {
    const row = await db.catalogEntity.findUnique({ where: key(dependencyType, dependencyId) });
    if (row) latest.set(dependencyType + ':' + dependencyId, row.payload);
  }

  const train = latest.get('TRAIN:' + schedule.trainId) || schedule.train;

  const stops = [...schedule.route.stops]
    .sort((a, b) => a.stopSequence - b.stopSequence)
    .map((stop) => ({
      ...stop,
      station: latest.get('STATION:' + stop.stationId) || stop.station,
      timing: schedule.timings.find((time) => time.routeStopId === stop.id),
    }));

  return {
    train,
    stops,
    active:
      schedule.status === 'PUBLISHED' &&
      train.status === 'ACTIVE' &&
      !train.deleted &&
      stops.every((stop) => stop.station.isActive && !stop.station.deleted),
  };
}

// Finds the row for one schedule on one date.
function runKey(scheduleId, originDate) {
  return { scheduleId_originDate: { scheduleId, originDate } };
}

// Turns "minutes after leaving the first station" into a real time. The first stop has no
// arrival and the last has no departure, so those stay empty.
function offsetToDate(origin, minutes) {
  return minutes === null ? null : origin.plus({ minutes }).toJSDate();
}

// The stop details that may change after a run exists.
function stopDetails(stop, origin) {
  return {
    code: stop.station.code,
    name: stop.station.name,
    timezone: stop.station.timezone,
    arrivalAt: offsetToDate(origin, stop.timing.arrivalOffsetMinutes),
    departureAt: offsetToDate(origin, stop.timing.departureOffsetMinutes),
  };
}

// Reports whether a stored row differs from the new values. Dates are compared by time,
// because two Date objects are never equal with ===.
function differs(stored, values) {
  return Object.entries(values).some(([field, value]) =>
    value instanceof Date ? stored[field]?.getTime() !== value.getTime() : stored[field] !== value,
  );
}

// Processes the queue of runs to build or update.
function createMaterializer({ prisma, logger, now = () => new Date() }) {
  // Stops selling a run whose schedule was archived or deleted. Existing bookings stay.
  async function suspendRun(db, existing) {
    if (!existing || existing.status === 'SUSPENDED') return;

    const run = await db.trainRun.update({
      where: { id: existing.id },
      data: { status: 'SUSPENDED', revision: { increment: 1 } },
    });

    await recordAvailability(db, run, 'SCHEDULE_UNAVAILABLE', now());
  }

  // Creates a run with its stops, coaches and every seat.
  async function createRun(db, { schedule, originDate, data, stops, origin }) {
    const run = await db.trainRun.create({
      data: { ...data, scheduleId: schedule.id, originDate },
    });

    await db.runStop.createMany({
      data: stops.map((stop) => ({
        runId: run.id,
        sequence: stop.stopSequence,
        stationId: stop.stationId,
        distanceMeters: stop.distanceFromOriginMeters,
        ...stopDetails(stop, origin),
      })),
    });

    const { coaches, coachTypes } = schedule.composition;
    const layouts = new Map(coachTypes.map((layout) => [layout.id, layout]));
    await db.runCoach.createMany({
      data: coaches.map((coach) => ({
        runId: run.id,
        coachCode: coach.coachCode,
        position: coach.position,
        coachTypeId: coach.coachTypeId,
        classCode: layouts.get(coach.coachTypeId).classCode,
      })),
    });

    const seats = coaches.flatMap((coach) =>
      layouts.get(coach.coachTypeId).seats.map((seat) => ({
        id: randomUUID(),
        runId: run.id,
        coachCode: coach.coachCode,
        seatNumber: seat.seatNumber,
        seatType: seat.seatType,
        isBookable: seat.isBookable,
      })),
    );

    for (let index = 0; index < seats.length; index += SEAT_BATCH_SIZE) {
      await db.seatInventory.createMany({ data: seats.slice(index, index + SEAT_BATCH_SIZE) });
    }

    await recordAvailability(db, run, 'INITIALIZED', now());
  }

  // Updates names and times on a run that already exists. Seats are never rebuilt, because
  // people may have booked them.
  async function updateRun(db, { existing, data, stops, origin }) {
    const storedStops = await db.runStop.findMany({
      where: { runId: existing.id },
      orderBy: { sequence: 'asc' },
    });

    let changed = differs(existing, data);
    for (const stop of stops) {
      const stored = storedStops.find((value) => value.sequence === stop.stopSequence);
      const details = stopDetails(stop, origin);
      if (!differs(stored, details)) continue;
      await db.runStop.update({
        where: { runId_sequence: { runId: existing.id, sequence: stop.stopSequence } },
        data: details,
      });
      changed = true;
    }

    if (!changed) return;

    const run = await db.trainRun.update({
      where: { id: existing.id },
      data: { ...data, revision: { increment: 1 } },
    });

    await recordAvailability(db, run, 'CATALOGUE_UPDATED', now());
  }

  // Brings one schedule and date up to date: creates, updates or suspends its run.
  async function materialize(db, job) {
    const source = await db.catalogEntity.findUnique({ where: key('SCHEDULE', job.schedule_id) });
    if (!source) return;
    const schedule = source.payload;

    const existing = await db.trainRun.findUnique({
      where: runKey(job.schedule_id, job.origin_date),
    });

    // An old catalogue event must not reopen a cancelled run or rewrite a finished one.
    if (existing?.status === 'CANCELLED') return;
    if (existing && existing.arrivalAt <= now()) return;
    if (schedule.deleted || schedule.status !== 'PUBLISHED') {
      await suspendRun(db, existing);
      return;
    }

    const { train, stops, active } = await snapshot(db, schedule);
    const originDate = isoDate(job.origin_date);
    const originTimezone = stops[0].station.timezone;
    if (!operating(schedule, originDate, originTimezone)) return;

    const origin = departure(originDate, schedule.originDepartureTime, originTimezone);
    const arrivalAt = offsetToDate(origin, stops.at(-1).timing.arrivalOffsetMinutes);
    if (!existing && arrivalAt <= now()) return;

    const data = {
      scheduleVersion: schedule.version,
      trainId: schedule.trainId,
      trainNumber: train.trainNumber,
      trainName: train.name,
      originTimezone,
      departureAt: origin.toJSDate(),
      arrivalAt,
      status: active ? 'OPEN' : 'SUSPENDED',
    };

    if (existing) await updateRun(db, { existing, data, stops, origin });
    else await createRun(db, { schedule, originDate: job.origin_date, data, stops, origin });
  }

  // Handles the oldest waiting job. The savepoint undoes a half-built run if something fails,
  // while still allowing the retry time to be saved. Returns false when no job is waiting.
  async function processNext(db) {
    await catalogLock(db);

    const [job] = await db.$queryRaw`
      SELECT * FROM inventory_jobs WHERE next_attempt_at <= NOW()
      ORDER BY created_at, origin_date LIMIT 1 FOR UPDATE SKIP LOCKED`;

    if (!job) return false;
    const where = runKey(job.schedule_id, job.origin_date);
    await db.$executeRawUnsafe('SAVEPOINT inventory_run');
    try {
      await materialize(db, job);
      await db.inventoryJob.delete({ where });
    } catch (error) {
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT inventory_run');
      const attempts = job.attempts + 1;
      await db.inventoryJob.update({
        where,
        data: { attempts, nextAttemptAt: nextRetryAt(attempts) },
      });
      logger.warn('Inventory initialization will be retried', {
        scheduleId: job.schedule_id,
        attempts,
        code: error.code || error.name,
      });
    }

    return true;
  }

  // Handles up to `limit` jobs, each in its own transaction.
  function run({ limit = 10 } = {}) {
    return repeatUntilIdle(
      () => prisma.$transaction(processNext, { timeout: 30000, maxWait: 10000 }),
      limit,
    );
  }

  return { run };
}

module.exports = { createMaterializer, snapshot };
