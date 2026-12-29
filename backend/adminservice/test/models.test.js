const assert = require('node:assert/strict');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const { before, after, describe, it } = require('node:test');
const config = require('../config');
if (!/^\/irctc_admin_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname)) {
  throw new Error(
    'Run model tests against a migrated irctc_admin_test_<hex> database, never the development database',
  );
}

const prisma = require('../config/prisma');
const ROLLBACK = new Error('Rollback isolated model test');

async function isolated(work) {
  try {
    await prisma.$transaction(
      async (db) => {
        await work(db);
        throw ROLLBACK;
      },
      { timeout: 30000 },
    );
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}

async function rejectChange(db, operation, expected) {
  await db.$executeRawUnsafe('SAVEPOINT expected_failure');
  try {
    await assert.rejects(operation, expected);
  } finally {
    await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT expected_failure');
    await db.$executeRawUnsafe('RELEASE SAVEPOINT expected_failure');
  }
}

async function publish(db, model, id) {
  return db[model].update({
    where: { id },
    data: { status: 'PUBLISHED', revision: { increment: 1 } },
  });
}

async function graph(db, published = false) {
  const suffix = randomBytes(4).toString('hex').toUpperCase();

  const a = await db.station.create({
    data: { code: 'A' + suffix, name: 'Station A', city: 'City A', state: 'State' },
  });
  const b = await db.station.create({
    data: { code: 'B' + suffix, name: 'Station B', city: 'City B', state: 'State' },
  });
  const train = await db.train.create({
    data: {
      trainNumber: String(randomInt(1, 10000000000)),
      name: 'Model test train',
      trainType: 'EXPRESS',
    },
  });
  const route = await db.route.create({
    data: { routeCode: 'R' + suffix, name: 'Loop route', version: 1 },
  });

  const stops = [];
  for (const [index, station] of [a, b, a].entries()) {
    stops.push(
      await db.routeStop.create({
        data: {
          routeId: route.id,
          stationId: station.id,
          stopSequence: index + 1,
          distanceFromOriginMeters: index * 100000,
        },
      }),
    );
  }

  const type = await db.coachType.create({
    data: {
      code: 'SL' + suffix,
      name: 'Sleeper layout',
      classCode: 'SLEEPER',
      layoutVersion: 1,
      seats: {
        create: [
          { seatNumber: '1', seatType: 'LOWER' },
          { seatNumber: '2', seatType: 'UPPER' },
        ],
      },
    },
  });
  const composition = await db.trainComposition.create({
    data: {
      trainId: train.id,
      version: 1,
      coaches: { create: { coachTypeId: type.id, coachCode: 'S1', position: 1 } },
    },
  });
  const schedule = await db.trainSchedule.create({
    data: {
      trainId: train.id,
      routeId: route.id,
      compositionId: composition.id,
      version: 1,
      runningDays: ['MONDAY', 'WEDNESDAY'],
      originDepartureTime: new Date('1970-01-01T23:30:00Z'),
      validFrom: new Date('2030-01-01'),
      validUntil: new Date('2030-12-31'),
    },
  });
  const times = [
    [null, 0],
    [90, 95],
    [240, null],
  ];

  for (const [index, stop] of stops.entries()) {
    await db.trainStopTiming.create({
      data: {
        scheduleId: schedule.id,
        routeId: route.id,
        routeStopId: stop.id,
        arrivalOffsetMinutes: times[index][0],
        departureOffsetMinutes: times[index][1],
      },
    });
  }

  if (published) {
    await publish(db, 'route', route.id);
    await publish(db, 'coachType', type.id);
    await publish(db, 'trainComposition', composition.id);
    await publish(db, 'trainSchedule', schedule.id);
  }

  return { a, b, train, route, stops, type, composition, schedule };
}

async function copySchedule(db, g, version, overrides = {}) {
  return db.trainSchedule.create({
    data: {
      trainId: g.train.id,
      routeId: g.route.id,
      compositionId: g.composition.id,
      version,
      runningDays: ['MONDAY'],
      originDepartureTime: new Date('1970-01-01T23:30:00Z'),
      validFrom: new Date('2030-01-01'),
      validUntil: new Date('2030-12-31'),
      ...overrides,
      timings: {
        create: g.stops.map((stop, index) => ({
          routeStopId: stop.id,
          arrivalOffsetMinutes: [null, 90, 240][index],
          departureOffsetMinutes: [0, 95, null][index],
        })),
      },
    },
  });
}

describe('admin catalogue models and PostgreSQL invariants', { timeout: 90000 }, () => {
  before(async () => {
    await prisma.$connect();
  });
  after(async () => {
    await prisma.$disconnect();
  });

  it('connects the catalogue, timetable, coach seats, audit, and outbox across all 12 models', async () =>
    isolated(async (db) => {
      const g = await graph(db, true);

      const schedule = await db.trainSchedule.findUniqueOrThrow({
        where: { id: g.schedule.id },
        include: {
          route: {
            include: { stops: { orderBy: { stopSequence: 'asc' }, include: { station: true } } },
          },
          composition: {
            include: { coaches: { include: { coachType: { include: { seats: true } } } } },
          },
          timings: true,
        },
      });

      assert.equal(schedule.status, 'PUBLISHED');
      assert.equal(schedule.route.stops[0].station.id, schedule.route.stops[2].station.id);
      assert.equal(schedule.composition.coaches[0].coachType.seats.length, 2);
      assert.equal(schedule.originDepartureTime.toISOString(), '1970-01-01T23:30:00.000Z');
      assert.equal(
        schedule.timings.find((time) => time.routeStopId === g.stops[1].id).arrivalOffsetMinutes,
        90,
      );

      const event = await db.adminOutboxEvent.create({
        data: {
          entityType: 'SCHEDULE',
          entityId: schedule.id,
          entityVersion: schedule.revision,
          eventType: 'train.schedule.published',
          payload: { scheduleId: schedule.id },
        },
      });

      await db.adminAuditLog.create({
        data: {
          actorUserId: randomUUID(),
          action: 'PUBLISH',
          entityType: 'SCHEDULE',
          entityId: schedule.id,
          changes: { eventId: event.eventId },
        },
      });
      assert.equal(await db.adminAuditLog.count({ where: { entityId: schedule.id } }), 1);
      assert.equal(event.publishedAt, null);

      const [{ class_code: code }] =
        await db.$queryRaw`SELECT class_code::text FROM coach_types WHERE id = ${g.type.id}::uuid`;

      assert.equal(code, 'SL');
    }));

  it('enforces unique station/train identifiers and valid station timezones', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      await rejectChange(
        db,
        () =>
          db.station.create({
            data: { code: g.a.code, name: 'Duplicate', city: 'City', state: 'State' },
          }),
        { code: 'P2002' },
      );
      await rejectChange(
        db,
        () =>
          db.train.create({
            data: { trainNumber: g.train.trainNumber, name: 'Duplicate', trainType: 'EXPRESS' },
          }),
        { code: 'P2002' },
      );
      await rejectChange(
        db,
        () => db.station.update({ where: { id: g.a.id }, data: { timezone: 'Invalid/Timezone' } }),
        /timezone/i,
      );
      await rejectChange(
        db,
        () => db.station.update({ where: { id: g.a.id }, data: { code: 'lowercase' } }),
        /constraint|station_values/i,
      );
    }));

  it('allows repeat stations but rejects duplicate stop positions and negative distances', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      await rejectChange(
        db,
        () =>
          db.routeStop.create({
            data: {
              routeId: g.route.id,
              stationId: g.b.id,
              stopSequence: 1,
              distanceFromOriginMeters: 0,
            },
          }),
        { code: 'P2002' },
      );
      await rejectChange(
        db,
        () =>
          db.routeStop.update({
            where: { id: g.stops[1].id },
            data: { distanceFromOriginMeters: -1 },
          }),
        /constraint|route_stop_values/i,
      );
      assert.equal(
        await db.routeStop.count({ where: { routeId: g.route.id, stationId: g.a.id } }),
        2,
      );
    }));

  it('rejects timings from another route and a composition belonging to another train', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      const other = await graph(db);
      await rejectChange(
        db,
        () =>
          db.trainStopTiming.create({
            data: {
              scheduleId: g.schedule.id,
              routeId: g.route.id,
              routeStopId: other.stops[0].id,
              departureOffsetMinutes: 0,
            },
          }),
        { code: 'P2003' },
      );
      await rejectChange(
        db,
        () =>
          db.trainSchedule.create({
            data: {
              trainId: other.train.id,
              routeId: g.route.id,
              compositionId: g.composition.id,
              version: 2,
              runningDays: ['MONDAY'],
              originDepartureTime: new Date('1970-01-01T10:00:00Z'),
              validFrom: new Date('2030-01-01'),
            },
          }),
        { code: 'P2003' },
      );
    }));

  it('validates weekdays, date ranges, offsets, and coach/seat uniqueness', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      for (const data of [
        { runningDays: [] },
        { runningDays: ['MONDAY', 'MONDAY'] },
        { validUntil: new Date('2029-01-01') },
      ]) {
        await rejectChange(
          db,
          () => db.trainSchedule.update({ where: { id: g.schedule.id }, data }),
          /constraint|schedule_values/i,
        );
      }

      await rejectChange(
        db,
        () =>
          db.trainStopTiming.update({
            where: {
              scheduleId_routeStopId: { scheduleId: g.schedule.id, routeStopId: g.stops[1].id },
            },
            data: { arrivalOffsetMinutes: 100, departureOffsetMinutes: 90 },
          }),
        /constraint|stop_timing_values/i,
      );
      await rejectChange(
        db,
        () =>
          db.coachSeatTemplate.create({
            data: { coachTypeId: g.type.id, seatNumber: '1', seatType: 'LOWER' },
          }),
        { code: 'P2002' },
      );
      await rejectChange(
        db,
        () =>
          db.trainCompositionCoach.create({
            data: {
              compositionId: g.composition.id,
              coachTypeId: g.type.id,
              coachCode: 'S2',
              position: 1,
            },
          }),
        { code: 'P2002' },
      );
    }));

  it('keeps published parents and child records immutable while allowing a new version', async () =>
    isolated(async (db) => {
      const g = await graph(db, true);
      for (const operation of [
        () => db.route.update({ where: { id: g.route.id }, data: { name: 'Changed' } }),
        () =>
          db.routeStop.update({
            where: { id: g.stops[1].id },
            data: { distanceFromOriginMeters: 999 },
          }),
        () => db.coachSeatTemplate.deleteMany({ where: { coachTypeId: g.type.id } }),
        () =>
          db.trainCompositionCoach.create({
            data: {
              compositionId: g.composition.id,
              coachTypeId: g.type.id,
              coachCode: 'S2',
              position: 2,
            },
          }),
        () =>
          db.trainStopTiming.updateMany({
            where: { scheduleId: g.schedule.id },
            data: { arrivalOffsetMinutes: 0 },
          }),
        () =>
          db.trainSchedule.update({
            where: { id: g.schedule.id },
            data: { validUntil: new Date('2030-06-01') },
          }),
        () => db.route.delete({ where: { id: g.route.id } }),
      ]) {
        await rejectChange(db, operation, /published|configuration/i);
      }

      await db.route.update({
        where: { id: g.route.id },
        data: { status: 'ARCHIVED', revision: { increment: 1 } },
      });
      await rejectChange(
        db,
        () => db.route.update({ where: { id: g.route.id }, data: { status: 'DRAFT' } }),
        /version|configuration/i,
      );

      const next = await db.route.create({
        data: { routeCode: g.route.routeCode, name: 'Next route', version: 2 },
      });

      assert.notEqual(next.id, g.route.id);
    }));

  it('requires complete routes, layouts, compositions, and timings before publication', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      await rejectChange(
        db,
        () => publish(db, 'trainComposition', g.composition.id),
        /coach layouts/i,
      );

      const empty = await db.route.create({
        data: { routeCode: 'EMPTY' + randomBytes(4).toString('hex'), name: 'Empty', version: 1 },
      });

      await rejectChange(db, () => publish(db, 'route', empty.id), /two consecutive stops/i);

      const emptyType = await db.coachType.create({
        data: { code: randomUUID(), name: 'Empty', classCode: 'SLEEPER', layoutVersion: 1 },
      });

      await rejectChange(db, () => publish(db, 'coachType', emptyType.id), /bookable seats/i);
      await publish(db, 'route', g.route.id);
      await publish(db, 'coachType', g.type.id);
      await publish(db, 'trainComposition', g.composition.id);
      await db.trainStopTiming.delete({
        where: {
          scheduleId_routeStopId: { scheduleId: g.schedule.id, routeStopId: g.stops[2].id },
        },
      });
      await rejectChange(
        db,
        () => publish(db, 'trainSchedule', g.schedule.id),
        /every route stop/i,
      );
    }));

  it('rejects backwards journeys and validates overnight endpoint timing', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      await publish(db, 'route', g.route.id);
      await publish(db, 'coachType', g.type.id);
      await publish(db, 'trainComposition', g.composition.id);
      await db.trainStopTiming.update({
        where: {
          scheduleId_routeStopId: { scheduleId: g.schedule.id, routeStopId: g.stops[1].id },
        },
        data: { arrivalOffsetMinutes: 250, departureOffsetMinutes: 260 },
      });
      await rejectChange(db, () => publish(db, 'trainSchedule', g.schedule.id), /chronological/i);
      await db.trainStopTiming.update({
        where: {
          scheduleId_routeStopId: { scheduleId: g.schedule.id, routeStopId: g.stops[1].id },
        },
        data: { arrivalOffsetMinutes: 90, departureOffsetMinutes: 95 },
      });
      await publish(db, 'trainSchedule', g.schedule.id);
      const arrival = new Date(g.schedule.originDepartureTime.getTime() + 90 * 60000);
      assert.equal(arrival.toISOString(), '1970-01-02T01:00:00.000Z');
    }));

  it('prevents overlapping published schedules but allows different operating days or validity periods', async () =>
    isolated(async (db) => {
      const g = await graph(db, true);
      const overlapping = await copySchedule(db, g, 2);
      await rejectChange(db, () => publish(db, 'trainSchedule', overlapping.id), /overlap/i);
      const tuesday = await copySchedule(db, g, 3, { runningDays: ['TUESDAY'] });
      await publish(db, 'trainSchedule', tuesday.id);

      const future = await copySchedule(db, g, 4, {
        validFrom: new Date('2031-01-01'),
        validUntil: null,
      });

      await publish(db, 'trainSchedule', future.id);
    }));

  it('allows calendar intersections with no shared actual operating date', async () =>
    isolated(async (db) => {
      const g = await graph(db, true);

      // 2030-12-31 is Tuesday. The new Monday service starts operating in January.
      const next = await copySchedule(db, g, 2, {
        validFrom: new Date('2030-12-31'),
        validUntil: new Date('2031-01-06'),
      });

      await publish(db, 'trainSchedule', next.id);
      assert.equal(
        (await db.trainSchedule.findUniqueOrThrow({ where: { id: next.id } })).status,
        'PUBLISHED',
      );
    }));

  it('increments entity revisions independently of configuration versions', async () =>
    isolated(async (db) => {
      const g = await graph(db, true);

      const station = await db.station.update({
        where: { id: g.a.id },
        data: { name: 'Renamed', revision: 999 },
      });

      assert.equal(station.revision, 2);
      const same = await db.station.update({ where: { id: g.a.id }, data: { revision: 999 } });
      assert.equal(same.revision, 2);

      const archived = await db.route.update({
        where: { id: g.route.id },
        data: { status: 'ARCHIVED' },
      });

      assert.equal(archived.version, 1);
      assert.equal(archived.revision, 3);
    }));

  it('serializes competing schedule publications for the same train', async () => {
    const fixture = await prisma.$transaction(
      async (db) => {
        const g = await graph(db);
        await publish(db, 'route', g.route.id);
        await publish(db, 'coachType', g.type.id);
        await publish(db, 'trainComposition', g.composition.id);
        const second = await copySchedule(db, g, 2);
        return { g, second };
      },
      { timeout: 30000 },
    );
    const results = await Promise.allSettled([
      prisma.$transaction((db) => publish(db, 'trainSchedule', fixture.g.schedule.id)),
      prisma.$transaction((db) => publish(db, 'trainSchedule', fixture.second.id)),
    ]);

    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const failure = results.find((result) => result.status === 'rejected');
    assert.match(failure.reason.message, /overlap/i);
  });

  it('protects station/train references and keeps audit entries append-only', async () =>
    isolated(async (db) => {
      const g = await graph(db);
      await rejectChange(db, () => db.station.delete({ where: { id: g.a.id } }), { code: 'P2003' });
      await rejectChange(db, () => db.train.delete({ where: { id: g.train.id } }), {
        code: 'P2003',
      });

      const audit = await db.adminAuditLog.create({
        data: {
          actorUserId: randomUUID(),
          action: 'CREATE',
          entityType: 'TRAIN',
          entityId: g.train.id,
          changes: { name: g.train.name },
        },
      });

      await rejectChange(
        db,
        () => db.adminAuditLog.update({ where: { id: audit.id }, data: { changes: {} } }),
        /append-only/i,
      );
      await rejectChange(
        db,
        () => db.adminAuditLog.delete({ where: { id: audit.id } }),
        /append-only/i,
      );
    }));

  it('deduplicates entity revisions in the outbox and rejects non-object payloads', async () =>
    isolated(async (db) => {
      const entityId = randomUUID();

      const data = {
        entityType: 'TRAIN',
        entityId,
        entityVersion: 1,
        eventType: 'train.created',
        payload: { entityId },
      };

      await db.adminOutboxEvent.create({ data });
      await rejectChange(db, () => db.adminOutboxEvent.create({ data }), { code: 'P2002' });
      await rejectChange(
        db,
        () =>
          db.adminOutboxEvent.create({ data: { ...data, entityVersion: 2, payload: ['invalid'] } }),
        /constraint|outbox_values/i,
      );
    }));

  it('rolls back catalogue, outbox, and audit changes as one transaction', async () => {
    const trainId = randomUUID();
    await assert.rejects(
      prisma.$transaction(async (db) => {
        await db.train.create({
          data: {
            id: trainId,
            trainNumber: String(randomInt(1, 10000000000)),
            name: 'Rolled back',
            trainType: 'EXPRESS',
          },
        });
        await db.adminOutboxEvent.create({
          data: {
            entityType: 'TRAIN',
            entityId: trainId,
            entityVersion: 1,
            eventType: 'train.created',
            payload: { trainId },
          },
        });
        await db.adminAuditLog.create({
          data: {
            actorUserId: randomUUID(),
            action: 'CREATE',
            entityType: 'TRAIN',
            entityId: trainId,
            changes: {},
          },
        });
        throw new Error('Simulated write failure');
      }),
      /Simulated write failure/,
    );
    assert.equal(await prisma.train.count({ where: { id: trainId } }), 0);
    assert.equal(await prisma.adminOutboxEvent.count({ where: { entityId: trainId } }), 0);
    assert.equal(await prisma.adminAuditLog.count({ where: { entityId: trainId } }), 0);
  });
});
