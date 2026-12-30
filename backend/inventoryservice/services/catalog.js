const { dates, dbDate } = require('./calendar');
const { CatalogError } = require('./catalogValidation');

// Keeps a local copy of the catalogue and decides which train runs need (re)building.

const PAGE_SIZE = 25;

// Lets one timetable change happen at a time, across all copies of this service. It also waits
// for seat changes to finish. PostgreSQL releases the lock when the transaction ends.
async function catalogLock(db) {
  await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('inventory:catalog'))`;
}

// Taken by work on one train run, such as holding seats. Many can share this lock at once, so
// different trains do not wait for each other, but a timetable change still waits for them all.
// It does not protect the run itself: also lock its train_runs row before changing it.
async function sharedCatalogLock(db) {
  await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock_shared(hashtext('inventory:catalog'))`;
}

// Finds the row for one station, train or schedule.
const key = (type, id) => ({ entityType_entityId: { entityType: type, entityId: id } });

// Reduces a schedule to the parts that seats and bookings depend on. Two schedules with the
// same text have the same stops, times and coaches, in any order.
function scheduleShape(value) {
  return JSON.stringify({
    trainId: value.trainId,
    routeId: value.routeId,
    compositionId: value.compositionId,
    version: value.version,
    runningDays: [...value.runningDays].sort(),
    originDepartureTime: value.originDepartureTime,
    validFrom: value.validFrom,
    validUntil: value.validUntil,
    stops: [...value.route.stops]
      .sort((a, b) => a.stopSequence - b.stopSequence)
      .map((stop) => [stop.id, stop.stationId, stop.stopSequence, stop.distanceFromOriginMeters]),
    timings: [...value.timings]
      .sort((a, b) => a.routeStopId.localeCompare(b.routeStopId))
      .map((time) => [time.routeStopId, time.arrivalOffsetMinutes, time.departureOffsetMinutes]),
    coaches: [...value.composition.coaches]
      .sort((a, b) => a.position - b.position)
      .map((coach) => [coach.coachCode, coach.position, coach.coachTypeId]),
    layouts: [...value.composition.coachTypes]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((layout) => [
        layout.id,
        layout.classCode,
        [...layout.seats]
          .sort((a, b) => a.seatNumber.localeCompare(b.seatNumber))
          .map((seat) => [seat.seatNumber, seat.seatType, seat.isBookable]),
      ]),
  });
}

// A published schedule may be archived but never edited, because people have booked it.
// Admins publish a new version instead, so a changed one means corrupt data.
function assertPublishedScheduleUnchanged(stored, incoming) {
  if (stored.deleted || stored.status === 'DRAFT') return;
  if (
    incoming.deleted ||
    incoming.status === 'DRAFT' ||
    scheduleShape(stored) !== scheduleShape(incoming)
  ) {
    throw new CatalogError('IMMUTABLE_INVENTORY_SCHEDULE_CHANGED');
  }
}

// Reads and writes the local catalogue copy and the queue of runs to build.
function createCatalogStore({ prisma, config, now = () => new Date() }) {
  // Saves an item when it is newer than the stored copy. Returns false for old or repeated data.
  async function upsert(db, type, data) {
    const existing = await db.catalogEntity.findUnique({ where: key(type, data.id) });
    if (existing && existing.sourceRevision >= data.revision) return false;
    if (existing && type === 'SCHEDULE') assertPublishedScheduleUnchanged(existing.payload, data);

    await db.catalogEntity.upsert({
      where: key(type, data.id),
      create: { entityType: type, entityId: data.id, sourceRevision: data.revision, payload: data },
      update: { sourceRevision: data.revision, payload: data, updatedAt: now() },
    });
    return true;
  }

  // Queues a build job for every date this schedule runs in the booking window.
  async function queueSchedule(db, id) {
    const source = await db.catalogEntity.findUnique({ where: key('SCHEDULE', id) });
    if (!source) return;
    const schedule = source.payload;
    const desired = new Set();
    if (!schedule.deleted && schedule.status === 'PUBLISHED') {
      const origin = schedule.route.stops.find((stop) => stop.stopSequence === 1);
      const latest = await db.catalogEntity.findUnique({ where: key('STATION', origin.stationId) });
      const zone = (latest?.payload || origin.station).timezone;
      for (const date of dates(schedule, zone, now(), config.windowDays)) desired.add(date);
    }

    // Existing, not-yet-finished runs must also observe archive/deactivation events.
    const existing = await db.trainRun.findMany({
      where: { scheduleId: id, arrivalAt: { gt: now() } },
      select: { originDate: true },
    });

    for (const row of existing) desired.add(row.originDate.toISOString().slice(0, 10));
    if (desired.size) {
      await db.inventoryJob.createMany({
        data: [...desired].map((date) => ({ scheduleId: id, originDate: dbDate(date) })),
        skipDuplicates: true,
      });
    }
  }

  // Lists the schedules that use a train or station.
  async function schedulesUsing(db, type, id) {
    const rows = await db.scheduleDependency.findMany({
      where: { dependencyType: type, dependencyId: id },
    });

    return rows.map((row) => row.scheduleId);
  }

  // Saves the train and stations that arrive inside a schedule event. Returns the other
  // schedules that must be refreshed because one of those was newer than the stored copy.
  async function saveDependencies(db, schedule) {
    await db.scheduleDependency.deleteMany({ where: { scheduleId: schedule.id } });
    if (schedule.deleted) return [];

    // The map removes repeats, such as a route that visits one station twice.
    const dependencies = new Map([
      ['TRAIN:' + schedule.train.id, { type: 'TRAIN', data: schedule.train }],
    ]);

    for (const stop of schedule.route.stops) {
      dependencies.set('STATION:' + stop.stationId, { type: 'STATION', data: stop.station });
    }

    const affected = [];
    for (const { type, data } of dependencies.values()) {
      if (await upsert(db, type, data)) affected.push(...(await schedulesUsing(db, type, data.id)));
      await db.scheduleDependency.create({
        data: { scheduleId: schedule.id, dependencyType: type, dependencyId: data.id },
      });
    }

    return affected;
  }

  // Saves one changed item and queues every schedule it affects. Returns whether it was new.
  async function applyChange(db, type, data) {
    if (!(await upsert(db, type, data))) return false;

    const affected = new Set(
      type === 'SCHEDULE'
        ? [...(await saveDependencies(db, data)), data.id]
        : await schedulesUsing(db, type, data.id),
    );

    for (const id of affected) await queueSchedule(db, id);
    return true;
  }

  // Applies one catalogue event. The event ID is stored in the same transaction, so a
  // repeated Kafka message changes nothing.
  async function apply(event) {
    return prisma.$transaction(
      async (db) => {
        await catalogLock(db);
        if (await db.processedEvent.findUnique({ where: { eventId: event.id } })) {
          return { status: 'duplicate' };
        }

        // Routes, coach types and compositions arrive inside schedules, so their own events
        // are recorded but need no work here.
        const { type, id, version } = event.aggregate;
        let status = 'ignored';
        if (['STATION', 'TRAIN', 'SCHEDULE'].includes(type)) {
          status = (await applyChange(db, type, event.data)) ? 'accepted' : 'stale';
        }

        await db.processedEvent.create({
          data: {
            eventId: event.id,
            entityType: type,
            entityId: id,
            entityRevision: version,
            status,
          },
        });
        return { status };
      },
      { timeout: 30000 },
    );
  }

  // Runs every hour so that new dates open for booking as days pass. Each schedule gets its
  // own short transaction, which lets waiting seat holds go in between.
  async function rollWindow() {
    let cursor;
    let rows;
    do {
      rows = await prisma.catalogEntity.findMany({
        where: { entityType: 'SCHEDULE', ...(cursor ? { entityId: { gt: cursor } } : {}) },
        orderBy: { entityId: 'asc' },
        take: PAGE_SIZE,
      });

      for (const row of rows) {
        await prisma.$transaction(
          async (db) => {
            await catalogLock(db);
            await queueSchedule(db, row.entityId);
          },
          { timeout: 30000 },
        );
      }

      cursor = rows.at(-1)?.entityId;
    } while (rows.length === PAGE_SIZE);
  }

  // Reports whether the first full copy of the catalogue has finished.
  async function initialized() {
    return Boolean(
      await prisma.inventoryCheckpoint.findUnique({ where: { key: 'initial_sync_completed' } }),
    );
  }

  return { apply, rollWindow, initialized, queueSchedule };
}

module.exports = { createCatalogStore, catalogLock, sharedCatalogLock, key };
