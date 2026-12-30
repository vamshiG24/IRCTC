const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, beforeEach, describe, it } = require('node:test');
const config = require('../config');
const inventoryConfig = require('../../inventoryservice/config');
if (
  !/^\/irctc_booking_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname) ||
  !/^\/irctc_inventory_test_[a-f0-9]+$/.test(new URL(inventoryConfig.databaseUrl).pathname)
) {
  throw new Error('Seat-selection tests require disposable booking and inventory databases');
}

const prisma = require('../config/prisma');
const source = require('../../inventoryservice/config/prisma');
const { createCatalogStore, catalogLock } = require('../../inventoryservice/services/catalog');
const { createMaterializer } = require('../../inventoryservice/services/materializer');
const { createAvailability } = require('../../inventoryservice/services/availability');
const { createHoldService } = require('../../inventoryservice/services/holds');
const { createRunService } = require('../../inventoryservice/services/runs');
const { createApp } = require('../../inventoryservice/app');
const { fixture, event } = require('../../inventoryservice/test/fixtures');
const { validateEvent } = require('../../inventoryservice/services/catalogValidation');
const { createBookings } = require('../services/bookings');
const { createSaga } = require('../services/saga');

describe('exact seat selection with PostgreSQL transactions and segment exclusions', () => {
  let clock;
  const now = () => new Date(clock);
  const logger = { warn() {}, error() {}, info() {} };

  const settings = {
    ...config,
    holdSeconds: 300,
    paymentEventSecret: 'seat-test-payment-secret-over-32-characters',
  };
  const catalog = createCatalogStore({
    prisma: source,
    config: { ...inventoryConfig, windowDays: 7 },
    now,
  });

  const materializer = createMaterializer({ prisma: source, logger, now });
  const maps = createAvailability({ prisma: source, now });
  const holds = createHoldService({ prisma: source, now });
  const runs = createRunService({ prisma: source, now });
  const bookings = createBookings({ prisma, config: settings, now });

  const saga = createSaga({
    prisma,
    config: settings,
    logger,
    now,
    inventory: {
      hold: holds.create,
      confirm: (id, userId) => holds.confirm(id, { userId }),
      release: (id, userId) => holds.release(id, { userId }),
    },
  });

  beforeEach(() => {
    clock = Date.parse('2030-01-06T12:00:00Z');
  });
  before(async () => {
    await prisma.fareRule.create({
      data: {
        classCode: 'SL',
        basePaise: 5000,
        perKmPaise: 100,
        minimumPaise: 10000,
        taxBasisPoints: 0,
        effectiveFrom: new Date('2029-01-01'),
        createdBy: randomUUID(),
      },
    });
  });
  after(async () => {
    await prisma.$disconnect();
    await source.$disconnect();
  });

  async function setup() {
    const g = fixture();
    await catalog.apply(validateEvent(event('SCHEDULE', g.schedule, 'published')));
    for (let n = 0; await source.inventoryJob.count(); n++) {
      if (n > 30) throw new Error('Inventory materialization failed');
      await materializer.run({ limit: 100 });
    }

    g.run = await source.trainRun.findUniqueOrThrow({
      where: {
        scheduleId_originDate: { scheduleId: g.schedule.id, originDate: new Date('2030-01-07') },
      },
    });
    g.seats = await source.seatInventory.findMany({
      where: { runId: g.run.id },
      orderBy: [{ coachCode: 'asc' }, { seatNumber: 'asc' }],
    });
    g.sl = g.seats.filter((seat) => seat.coachCode === 'S1' && seat.isBookable);
    return g;
  }

  const query = (g, extra = {}) => ({
    scheduleId: g.schedule.id,
    originDate: '2030-01-07',
    fromSequence: 1,
    toSequence: 3,
    classCode: 'SL',
    ...extra,
  });
  const holdBody = (g, ids, extra = {}) => ({
    userId: randomUUID(),
    runId: g.run.id,
    fromSequence: 1,
    toSequence: 3,
    classCode: 'SL',
    quantity: ids.length,
    requestedSeatIds: ids,
    deadlineAt: new Date(clock + 300000).toISOString(),
    ...extra,
  });

  // Waits until PostgreSQL reports that some request is waiting for a lock.
  async function untilSomeoneWaits() {
    for (let n = 0; n < 200; n++) {
      const [{ waiting }] = await source.$queryRaw`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;
      if (waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('No request is waiting for a lock');
  }

  const flattened = (map) => map.data.coaches.flatMap((coach) => coach.seats);

  it('shows only overlapping booked/locked segments, excludes expired holds, and leaks no owner data', async () => {
    const g = await setup();
    const seat = g.sl[0];

    await source.seatAllocation.create({
      data: {
        runId: g.run.id,
        seatId: seat.id,
        fromSequence: 1,
        toSequence: 2,
        status: 'BOOKED',
        userId: randomUUID(),
      },
    });
    await source.seatAllocation.create({
      data: {
        runId: g.run.id,
        seatId: seat.id,
        fromSequence: 2,
        toSequence: 3,
        status: 'HELD',
        expiresAt: new Date(clock + 60000),
        userId: randomUUID(),
      },
    });
    await source.seatAllocation.create({
      data: {
        runId: g.run.id,
        seatId: g.sl[1].id,
        fromSequence: 1,
        toSequence: 3,
        status: 'HELD',
        expiresAt: new Date(clock - 1000),
        userId: randomUUID(),
      },
    });
    const first = flattened(await maps.seatMap(query(g, { toSequence: 2 })));
    assert.equal(first.find((row) => row.seatId === seat.id).status, 'BOOKED');
    const second = flattened(await maps.seatMap(query(g, { fromSequence: 2 })));
    assert.equal(second.find((row) => row.seatId === seat.id).status, 'LOCKED');
    const full = await maps.seatMap(query(g));
    const occupied = flattened(full).find((row) => row.seatId === seat.id);
    assert.equal(occupied.booked, true);
    assert.equal(occupied.locked, true);
    assert.equal(occupied.selectable, false);
    assert.equal(flattened(full).find((row) => row.seatId === g.sl[1].id).status, 'AVAILABLE');
    assert.equal(
      flattened(full).find((row) => !g.sl.some((seat) => seat.id === row.seatId)).status,
      'UNAVAILABLE',
    );
    assert.equal(full.data.coaches.length, 1);
    for (const key of ['userId', 'bookingId', 'expiresAt']) {
      assert.equal(JSON.stringify(full).includes(`"${key}"`), false);
    }
  });
  it('holds the exact seats in passenger order, and retries cannot change the selection', async () => {
    const g = await setup();
    const id = randomUUID();
    const ids = [g.sl[1].id, g.sl[0].id];
    const body = holdBody(g, ids);

    const result = await holds.create(id, body);
    assert.equal(result.status, 'HELD');
    assert.deepEqual(
      result.snapshot.seats.map((seat) => seat.seatId),
      ids,
    );
    assert.deepEqual(
      result.snapshot.seats.map((seat) => seat.passengerIndex),
      [0, 1],
    );
    assert.deepEqual(await holds.create(id, body), result);
    assert.equal(await source.seatAllocation.count({ where: { bookingId: id } }), 2);
    await assert.rejects(
      holds.create(id, { ...body, requestedSeatIds: [...ids].reverse() }),
      (error) => error.statusCode === 409,
    );
  });
  it('allows exactly one competing hold for the same seat and segment', async () => {
    const g = await setup();
    const ids = [g.sl[0].id];

    const results = await Promise.all([
      holds.create(randomUUID(), holdBody(g, ids)),
      holds.create(randomUUID(), holdBody(g, ids)),
    ]);

    assert.deepEqual(results.map((row) => row.status).sort(), ['HELD', 'REJECTED']);
    assert.equal(
      results.find((row) => row.status === 'REJECTED').snapshot.reason,
      'SELECTED_SEATS_UNAVAILABLE',
    );
    assert.equal(
      await source.seatAllocation.count({ where: { runId: g.run.id, status: 'HELD' } }),
      1,
    );
  });
  it('reuses the same selected seat on adjacent segments, but rejects an overlapping through journey', async () => {
    const g = await setup();
    const ids = [g.sl[0].id];

    const first = await holds.create(randomUUID(), holdBody(g, ids, { toSequence: 2 }));
    const second = await holds.create(randomUUID(), holdBody(g, ids, { fromSequence: 2 }));
    assert.equal(first.status, 'HELD');
    assert.equal(second.status, 'HELD');
    assert.equal((await holds.create(randomUUID(), holdBody(g, ids))).status, 'REJECTED');
  });
  it('rejects an entire selected group without holding free seats or substituting replacements', async () => {
    const g = await setup();
    await holds.create(randomUUID(), holdBody(g, [g.sl[0].id]));

    const id = randomUUID();

    const result = await holds.create(
      id,
      holdBody(
        g,
        g.sl.map((seat) => seat.id),
      ),
    );

    assert.equal(result.status, 'REJECTED');
    assert.equal(await source.seatAllocation.count({ where: { bookingId: id } }), 0);
    assert.equal(
      flattened(await maps.seatMap(query(g))).find((row) => row.seatId === g.sl[1].id).selectable,
      true,
    );
  });
  it('rejects seats in another run or class, non-bookable seats, duplicate ids and mismatched quantities', async () => {
    const g = await setup();
    const other = await setup();

    for (const id of [
      randomUUID(),
      other.sl[0].id,
      g.seats.find((seat) => seat.coachCode === 'A1').id,
      g.seats.find((seat) => !seat.isBookable).id,
    ]) {
      assert.equal((await holds.create(randomUUID(), holdBody(g, [id]))).status, 'REJECTED');
    }

    await assert.rejects(holds.create(randomUUID(), holdBody(g, [g.sl[0].id, g.sl[0].id])));
    await assert.rejects(
      holds.create(randomUUID(), holdBody(g, [g.sl[0].id, g.sl[0].id.toUpperCase()])),
    );
    await assert.rejects(holds.create(randomUUID(), holdBody(g, [g.sl[0].id], { quantity: 2 })));
    assert.equal(
      (await holds.create(randomUUID(), holdBody(g, [g.sl[0].id.toUpperCase()]))).snapshot.seats[0]
        .seatId,
      g.sl[0].id,
    );
  });
  it('answers a taken seat without waiting for the lock, while a free seat still waits', async () => {
    const g = await setup();
    const taken = [g.sl[0].id];
    assert.equal((await holds.create(randomUUID(), holdBody(g, taken))).status, 'HELD');

    let freeSeatAnswered = false;
    let waiting;

    await source.$transaction(
      async (db) => {
        await catalogLock(db);
        waiting = holds.create(randomUUID(), holdBody(g, [g.sl[1].id])).then((result) => {
          freeSeatAnswered = true;
          return result;
        });

        const refused = await holds.create(randomUUID(), holdBody(g, taken));
        assert.equal(refused.status, 'REJECTED');
        assert.equal(refused.snapshot.reason, 'SELECTED_SEATS_UNAVAILABLE');
        assert.equal(freeSeatAnswered, false);
      },
      { timeout: 10000 },
    );

    assert.equal((await waiting).status, 'HELD');
  });
  it('keeps quick refusals repeatable and tied to one request', async () => {
    const g = await setup();
    const taken = [g.sl[0].id];
    const owner = randomUUID();
    const ownerBody = holdBody(g, taken);
    const held = await holds.create(owner, ownerBody);

    // The owner asking again gets the hold back, not "already taken".
    assert.deepEqual(await holds.create(owner, ownerBody), held);

    const id = randomUUID();
    const body = holdBody(g, taken);
    const answers = await Promise.all(Array.from({ length: 5 }, () => holds.create(id, body)));
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.equal(answers[0].status, 'REJECTED');

    for (const changed of [{ userId: randomUUID() }, { toSequence: 2 }]) {
      await assert.rejects(
        holds.create(id, { ...body, ...changed }),
        (error) => error.statusCode === 409,
      );
    }

    // A refusal is final for that booking, even after the seat becomes free.
    await holds.release(owner, { userId: ownerBody.userId });
    assert.equal((await holds.create(id, body)).status, 'REJECTED');
    assert.equal((await holds.create(randomUUID(), holdBody(g, taken))).status, 'HELD');
  });
  it('still explains closed runs, pending updates and bad journeys when the seat is taken', async () => {
    const g = await setup();
    const taken = [g.sl[0].id];
    await holds.create(randomUUID(), holdBody(g, taken));

    const late = await holds.create(
      randomUUID(),
      holdBody(g, taken, { deadlineAt: new Date(clock - 1000).toISOString() }),
    );
    assert.equal(late.snapshot.reason, 'HOLD_DEADLINE');
    await assert.rejects(
      holds.create(randomUUID(), holdBody(g, taken, { toSequence: 99 })),
      (error) => error.statusCode === 400,
    );

    await source.trainRun.update({ where: { id: g.run.id }, data: { status: 'SUSPENDED' } });
    const closed = await holds.create(randomUUID(), holdBody(g, taken));
    assert.equal(closed.snapshot.reason, 'RUN_UNAVAILABLE');

    await source.trainRun.update({ where: { id: g.run.id }, data: { status: 'OPEN' } });
    await source.inventoryJob.create({
      data: { scheduleId: g.schedule.id, originDate: g.run.originDate },
    });
    await assert.rejects(
      holds.create(randomUUID(), holdBody(g, taken)),
      (error) => error.statusCode === 503,
    );
    await source.inventoryJob.deleteMany({ where: { scheduleId: g.schedule.id } });
  });
  it('gives one seat to exactly one of 200 buyers and answers everyone', async () => {
    const g = await setup();
    const results = await Promise.all(
      Array.from({ length: 200 }, () => holds.create(randomUUID(), holdBody(g, [g.sl[0].id]))),
    );

    assert.equal(results.filter((row) => row.status === 'HELD').length, 1);
    assert.equal(results.filter((row) => row.status === 'REJECTED').length, 199);
    assert.equal(
      await source.seatAllocation.count({ where: { runId: g.run.id, status: 'HELD' } }),
      1,
    );
  });
  it('books another train while one train is locked, and makes the same train wait', async () => {
    const busy = await setup();
    const free = await setup();
    let sameTrainAnswered = false;
    let waiting;

    await source.$transaction(
      async (db) => {
        await db.$queryRaw`SELECT id FROM train_runs WHERE id=${busy.run.id}::uuid FOR UPDATE`;
        waiting = holds.create(randomUUID(), holdBody(busy, [busy.sl[0].id])).then((result) => {
          sameTrainAnswered = true;
          return result;
        });
        await untilSomeoneWaits();

        const id = randomUUID();
        const body = holdBody(free, [free.sl[0].id]);
        assert.equal((await holds.create(id, body)).status, 'HELD');
        assert.equal((await holds.confirm(id, { userId: body.userId })).status, 'CONFIRMED');
        assert.equal((await holds.release(id, { userId: body.userId })).status, 'RELEASED');
        assert.equal(sameTrainAnswered, false);
      },
      { timeout: 10000 },
    );

    assert.equal((await waiting).status, 'HELD');
  });
  it('does not confirm a hold that expired while the request waited for the train', async () => {
    const g = await setup();
    const id = randomUUID();
    const body = holdBody(g, [g.sl[0].id]);
    await holds.create(id, body);
    let confirming;

    await source.$transaction(
      async (db) => {
        await db.$queryRaw`SELECT id FROM train_runs WHERE id=${g.run.id}::uuid FOR UPDATE`;
        confirming = holds.confirm(id, { userId: body.userId });
        confirming.catch(() => {});
        await untilSomeoneWaits();
        await db.seatAllocation.updateMany({
          where: { bookingId: id },
          data: { status: 'EXPIRED' },
        });
        await db.inventoryHold.update({ where: { bookingId: id }, data: { status: 'EXPIRED' } });
      },
      { timeout: 10000 },
    );

    assert.equal((await confirming).status, 'EXPIRED');
    assert.equal((await holds.create(randomUUID(), holdBody(g, [g.sl[0].id]))).status, 'HELD');
  });
  it('stays correct when bookings, expiry and timetable updates run together', async () => {
    const trains = [await setup(), await setup(), await setup()];

    // Booking tries again while a timetable update is waiting, so the test does the same.
    const retry = async (work) => {
      for (let n = 0; n < 100; n++) {
        try {
          const result = await work();
          if (result.status !== 'RUN_UNAVAILABLE') return result.status;
        } catch (error) {
          if (error.statusCode !== 503) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('The timetable update never finished');
    };

    // Each buyer picks from a few seats, so many of them want the same one.
    const buyer = async (n) => {
      const g = trains[n % trains.length];
      const id = randomUUID();
      const body = holdBody(g, [g.sl[n % Math.min(4, g.sl.length)].id]);
      if ((await retry(() => holds.create(id, body))) !== 'HELD') return 'REJECTED';
      const finish = n % 2 ? holds.release : holds.confirm;
      return retry(() => finish(id, { userId: body.userId }));
    };

    const updateTimetable = async () => {
      await catalog.rollWindow();
      while (await source.inventoryJob.count()) await materializer.run({ limit: 100 });
    };

    const results = await Promise.all([
      ...Array.from({ length: 60 }, (_, n) => buyer(n)),
      ...Array.from({ length: 5 }, () => runs.expire()),
      updateTimetable(),
      updateTimetable(),
    ]);
    const statuses = results.slice(0, 60);
    assert.ok(statuses.every((status) => ['REJECTED', 'RELEASED', 'CONFIRMED'].includes(status)));

    for (const { run } of trains) {
      const booked = await source.seatAllocation.findMany({
        where: { runId: run.id, status: { in: ['HELD', 'BOOKED'] } },
      });
      assert.equal(new Set(booked.map((row) => row.seatId)).size, booked.length);

      // Every change to a run raises its revision by one, so none was lost.
      const revisions = await source.inventoryOutboxEvent.findMany({
        where: { runId: run.id },
        distinct: ['revision'],
        select: { revision: true },
      });
      const latest = await source.trainRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(revisions.length, latest.revision);
    }
  });
  it('makes expired holds selectable immediately and safely reallocates them before expiry polling', async () => {
    const g = await setup();
    const ids = [g.sl[0].id];
    const old = randomUUID();

    await holds.create(old, holdBody(g, ids));
    clock += 301000;
    assert.equal(
      flattened(await maps.seatMap(query(g))).find((seat) => seat.seatId === ids[0]).selectable,
      true,
    );
    assert.equal((await holds.create(randomUUID(), holdBody(g, ids))).status, 'HELD');
    assert.equal(
      (await source.inventoryHold.findUnique({ where: { bookingId: old } })).status,
      'EXPIRED',
    );
  });
  it('moves chosen seats through locked, booked and released states', async () => {
    const g = await setup();
    const id = randomUUID();
    const body = holdBody(g, [g.sl[0].id]);

    await holds.create(id, body);

    const status = async () =>
      flattened(await maps.seatMap(query(g))).find((seat) => seat.seatId === g.sl[0].id).status;

    assert.equal(await status(), 'LOCKED');
    await holds.confirm(id, { userId: body.userId });
    assert.equal(await status(), 'BOOKED');
    await holds.release(id, { userId: body.userId });
    assert.equal(await status(), 'AVAILABLE');
  });
  it('persists selected ids across saga restart and preserves booking idempotency', async () => {
    const g = await setup();
    const userId = randomUUID();
    const key = randomUUID();

    const body = {
      runId: g.run.id,
      fromSequence: 1,
      toSequence: 3,
      classCode: 'SL',
      passengers: [{ name: 'Seat Tester', age: 25, gender: 'OTHER' }],
      requestedSeatIds: [g.sl[1].id],
    };

    const result = await bookings.create(userId, key, body);
    assert.equal((await bookings.create(userId, key, body)).data.id, result.data.id);
    await assert.rejects(
      bookings.create(userId, key, { ...body, requestedSeatIds: [g.sl[0].id] }),
      (error) => error.statusCode === 409,
    );
    assert.deepEqual(
      (await prisma.booking.findUnique({ where: { id: result.data.id } })).requestedSeatIds,
      body.requestedSeatIds,
    );
    await saga.run({ limit: 1, bookingId: result.data.id });
    const row = await prisma.booking.findUniqueOrThrow({ where: { id: result.data.id } });
    assert.equal(row.state, 'AWAITING_PAYMENT');
    assert.equal(row.seats[0].seatId, g.sl[1].id);
    await assert.rejects(bookings.create(userId, randomUUID(), { ...body, requestedSeatIds: [] }));
    await assert.rejects(
      bookings.create(userId, randomUUID(), {
        ...body,
        requestedSeatIds: [g.sl[0].id, g.sl[0].id],
      }),
    );
  });
  it('keeps automatic assignment compatible for older clients that omit seat selection', async () => {
    const g = await setup();
    const id = randomUUID();
    const body = holdBody(g, [g.sl[0].id]);

    delete body.requestedSeatIds;
    assert.equal((await holds.create(id, body)).status, 'HELD');
  });
  it('compensates a booking with taken selected seats without creating a payment command', async () => {
    const g = await setup();
    const selected = [g.sl[0].id];

    await holds.create(randomUUID(), holdBody(g, selected));

    const body = {
      runId: g.run.id,
      fromSequence: 1,
      toSequence: 3,
      classCode: 'SL',
      passengers: [{ name: 'Seat Tester', age: 25, gender: 'OTHER' }],
      requestedSeatIds: selected,
    };

    const booking = (await bookings.create(randomUUID(), randomUUID(), body)).data;
    await saga.run({ limit: 1, bookingId: booking.id });
    await saga.run({ limit: 1, bookingId: booking.id });
    const row = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    assert.equal(row.state, 'FAILED');
    assert.equal(row.failureCode, 'SELECTED_SEATS_UNAVAILABLE');
    assert.equal(await prisma.bookingOutboxEvent.count({ where: { bookingId: booking.id } }), 0);
    assert.equal(await source.seatAllocation.count({ where: { bookingId: booking.id } }), 0);
  });
  it('does not expose selectable seats when the journey is closed or has a pending catalogue update', async () => {
    const g = await setup();
    await source.trainRun.update({ where: { id: g.run.id }, data: { status: 'SUSPENDED' } });
    assert.equal(
      flattened(await maps.seatMap(query(g))).some((seat) => seat.selectable),
      false,
    );
    await source.inventoryJob.create({
      data: { scheduleId: g.schedule.id, originDate: g.run.originDate },
    });
    await assert.rejects(maps.seatMap(query(g)), (error) => error.statusCode === 503);
  });
  it('serves the map through the trusted inventory HTTP route with validation and no caching', async () => {
    const g = await setup();
    const secret = 'seat-test-gateway-secret-over-32-characters';

    const server = createApp({
      config: { ...inventoryConfig, gatewaySharedSecret: secret },
      logger,
      runtime: { ready: async () => true, availability: maps },
    }).listen(0, '127.0.0.1');

    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/v1/inventory/seat-map?${new URLSearchParams(query(g))}`;
      const response = await fetch(url, { headers: { 'X-Gateway-Key': secret } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal((await response.json()).data.coaches[0].coachCode, 'S1');
      const invalid = await fetch(url + '&unknown=1', { headers: { 'X-Gateway-Key': secret } });
      assert.equal(invalid.status, 400);
      await invalid.text();
      let forwarded = false;
      require('../../apigateway/routes/inventoryRoutes')({
        inventoryProxy: {
          middleware() {
            forwarded = true;
          },
        },
      })({ method: 'GET', path: '/api/v1/inventory/seat-map' }, {}, () =>
        assert.fail('Map route not forwarded'),
      );
      assert.equal(forwarded, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
