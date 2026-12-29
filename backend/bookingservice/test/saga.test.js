const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { describe, it, before, after, beforeEach } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.BOOKING_INVENTORY_SECRET = randomBytes(40).toString('hex');
process.env.PAYMENT_EVENT_SECRET = randomBytes(40).toString('hex');
process.env.GATEWAY_SHARED_SECRET = randomBytes(40).toString('hex');
const config = require('../config');
const sourceConfig = require('../../inventoryservice/config');
if (
  !/^\/irctc_booking_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname) ||
  !/^\/irctc_inventory_test_[a-f0-9]+$/.test(new URL(sourceConfig.databaseUrl).pathname)
) {
  throw new Error('Use disposable booking and inventory test databases');
}

const prisma = require('../config/prisma');
const source = require('../../inventoryservice/config/prisma');
const kafka = require('../config/kafka');
const { fixture, event } = require('../../inventoryservice/test/fixtures');
const { validateEvent } = require('../../inventoryservice/services/catalogValidation');
const { createCatalogStore } = require('../../inventoryservice/services/catalog');
const { createMaterializer } = require('../../inventoryservice/services/materializer');
const { createHoldService } = require('../../inventoryservice/services/holds');
const { createAvailability } = require('../../inventoryservice/services/availability');
const { createRunService } = require('../../inventoryservice/services/runs');
const { snapshotsForRun } = require('../../inventoryservice/services/searchSnapshot');
const { createApp: createInventoryApp } = require('../../inventoryservice/app');
const { createApp } = require('../app');
const { createBookings } = require('../services/bookings');
const { createInventoryClient } = require('../services/inventoryClient');
const { createSaga } = require('../services/saga');
const { createNotifications } = require('../services/notifications');
const { createEventHandler } = require('../services/events');
const { createConsumer } = require('../consumers/events');
const { createPublisher } = require('../services/publisher');
const { sign, verify } = require('../../shared/paymentContract');
const { createTopics } = require('../../shared/test/createTopics');
const warnings = [];

const logger = {
  info() {},
  error() {},
  warn(message, data) {
    warnings.push({ message, ...data });
  },
};

describe('Booking saga and real Inventory holds', { timeout: 180000 }, () => {
  let clock;
  const now = () => new Date(clock);
  const settings = { ...config, holdSeconds: 300 };
  const store = createBookings({ prisma, config: settings, now });
  const handler = createEventHandler({ prisma, config: settings, now });
  const holds = createHoldService({ prisma: source, now });

  const catalogue = createCatalogStore({
    prisma: source,
    config: { ...sourceConfig, windowDays: 7 },
    now,
  });

  const materializer = createMaterializer({ prisma: source, logger, now });

  const inputTopic = 'irctc-booking-pay-test-' + randomUUID();
  const inventoryTopic = 'irctc-booking-inv-test-' + randomUUID();
  const outputTopic = 'irctc-booking-commands-test-' + randomUUID();
  const dlq = 'irctc-booking-dlq-test-' + randomUUID();
  const group = 'irctc-booking-test-' + randomUUID();
  const readerGroup = 'irctc-booking-reader-' + randomUUID();
  const admin = kafka.admin();
  const producer = kafka.producer({ allowAutoTopicCreation: false });
  const reader = kafka.consumer({ groupId: readerGroup });
  const output = [];
  const dead = [];

  let offline = false;
  let failed = 0;
  let client;
  let saga;
  let sourceServer;
  let bookingServer;
  let base;
  let sourceUrl;

  const consumer = createConsumer({
    kafka,
    logger,
    config: {
      ...settings,
      kafkaGroupId: group,
      paymentEventTopic: inputTopic,
      inventoryTopic,
      dlqTopic: dlq,
    },
    handler: {
      payment: async (event) => {
        if (offline) {
          failed++;
          throw new Error('DB down');
        }

        return handler.payment(event);
      },
      inventory: handler.inventory,
    },
  });

  async function until(fn, label) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      if (await fn()) return;
      await delay(30);
    }

    throw new Error('Timed out: ' + label);
  }

  async function row(id) {
    return prisma.booking.findUniqueOrThrow({ where: { id } });
  }

  async function step(id, worker = saga) {
    const before = await row(id);
    await prisma.booking.update({ where: { id }, data: { nextAttemptAt: now() } });
    await worker.run({ limit: 1, bookingId: id });
    if (before.state !== 'COMPENSATING' && (await row(id)).state === 'COMPENSATING') {
      await worker.run({ limit: 1, bookingId: id });
    }

    return row(id);
  }

  async function setup() {
    const g = fixture();
    await catalogue.apply(validateEvent(event('SCHEDULE', g.schedule, 'published')));
    for (let n = 0; await source.inventoryJob.count(); n++) {
      if (n > 30) throw new Error('Source jobs failed');
      await materializer.run({ limit: 100 });
    }

    g.run = await source.trainRun.findUniqueOrThrow({
      where: {
        scheduleId_originDate: { scheduleId: g.schedule.id, originDate: new Date('2030-01-07') },
      },
    });
    return g;
  }

  const body = (g, extra = {}) => ({
    runId: g.run.id,
    fromSequence: 1,
    toSequence: 3,
    classCode: 'SL',
    passengers: [{ name: 'Test Traveller', age: 25, gender: 'OTHER' }],
    ...extra,
  });

  async function create(g, extra = {}, userId = randomUUID()) {
    return (await store.create(userId, randomUUID(), body(g, extra))).data;
  }

  async function payment(id, type = 'payment.succeeded', changes = {}) {
    const book = await row(id);
    return sign(
      {
        id: randomUUID(),
        version: 1,
        type,
        occurredAt: now().toISOString(),
        data: {
          bookingId: id,
          attemptId: book.attemptId,
          commandId: type.startsWith('payment.refund')
            ? book.refundCommandId
            : book.paymentCommandId,
          amountPaise: book.amountPaise,
          currency: 'INR',
          paymentReference: book.paymentReference || 'test-provider-' + randomUUID(),
          ...changes,
        },
      },
      settings.paymentEventSecret,
    );
  }

  const publishEvent = (event) =>
    producer.send({
      topic: inputTopic,
      acks: -1,
      messages: [{ key: event.data.bookingId, value: JSON.stringify(event) }],
    });

  beforeEach(() => {
    clock = Date.parse('2030-01-06T12:00:00Z');
  });
  before(async () => {
    for (const [classCode, perKmPaise] of Object.entries({
      SL: 100,
      '3A': 200,
      '2A': 300,
      '1A': 500,
      CC: 150,
      '2S': 75,
      EC: 400,
      '3E': 175,
    })) {
      await prisma.fareRule.create({
        data: {
          classCode,
          basePaise: 0,
          perKmPaise,
          minimumPaise: 100,
          taxBasisPoints: 0,
          effectiveFrom: new Date('2029-01-01'),
          createdBy: randomUUID(),
        },
      });
    }

    clock = Date.parse('2030-01-06T12:00:00Z');
    await admin.connect();
    await createTopics(
      admin,
      [inputTopic, inventoryTopic, outputTopic, dlq].map((topic) => ({
        topic,
        numPartitions: 1,
        replicationFactor: 1,
      })),
    );
    await producer.connect();
    await reader.connect();
    await reader.subscribe({ topics: [outputTopic, dlq], fromBeginning: true });
    await reader.run({
      eachMessage: async ({ topic, message }) =>
        (topic === dlq ? dead : output).push(JSON.parse(message.value.toString())),
    });
    await consumer.start();
    await until(() => consumer.state.ready, 'consumer join');
    sourceServer = createInventoryApp({
      config: sourceConfig,
      prisma: source,
      now,
      logger,
      runtime: {
        ready: async () => true,
        availability: createAvailability({ prisma: source, now }),
        runs: createRunService({ prisma: source, now }),
      },
    }).listen(0);
    await new Promise((resolve) => sourceServer.once('listening', resolve));
    sourceUrl = 'http://localhost:' + sourceServer.address().port;
    client = createInventoryClient({ config: { ...settings, inventoryServiceUrl: sourceUrl } });
    saga = createSaga({ prisma, inventory: client, config: settings, logger, now });
    bookingServer = createApp({
      config: settings,
      logger,
      runtime: { ready: async () => true, bookings: store },
    }).listen(0);
    await new Promise((resolve) => bookingServer.once('listening', resolve));
    base = 'http://localhost:' + bookingServer.address().port;
  });
  after(async () => {
    for (const server of [bookingServer, sourceServer]) {
      if (server) await new Promise((resolve) => server.close(resolve));
    }

    client?.close();
    await consumer.stop();
    await reader.stop();
    await reader.disconnect();
    await producer.disconnect();
    await admin.deleteGroups([group, readerGroup]);
    await admin.deleteTopics({ topics: [inputTopic, inventoryTopic, outputTopic, dlq] });
    await admin.disconnect();
    await source.$disconnect();
    await prisma.$disconnect();
  });
  it('holds partial segments atomically, reuses adjacent seats, and rejects an incomplete group', async () => {
    const g = await setup();
    const first = await create(g, { toSequence: 2 });
    const second = await create(g, { fromSequence: 2 });
    await step(first.id);
    await step(second.id);
    assert.equal((await row(first.id)).seats[0].seatId, (await row(second.id)).seats[0].seatId);

    const group = await create(g, {
      passengers: [
        { name: 'One', age: 20, gender: 'OTHER' },
        { name: 'Two', age: 20, gender: 'OTHER' },
      ],
    });

    const failed = await step(group.id);
    assert.equal(failed.state, 'FAILED');
    assert.equal(await source.seatAllocation.count({ where: { bookingId: group.id } }), 0);
    assert.equal((await row(first.id)).state, 'AWAITING_PAYMENT');
    assert.equal(await source.inventoryOutboxEvent.count({ where: { runId: g.run.id } }), 6);
  });
  it('binds idempotency to the owner and request, including concurrent duplicate posts', async () => {
    const g = await setup();
    const userId = randomUUID();
    const key = randomUUID();

    const results = await Promise.all([
      store.create(userId, key, body(g)),
      store.create(userId, key, body(g)),
    ]);

    assert.equal(results[0].data.id, results[1].data.id);
    assert.equal(await prisma.booking.count({ where: { userId } }), 1);
    await assert.rejects(
      store.create(userId, key, body(g, { toSequence: 2 })),
      (error) => error.statusCode === 409,
    );
  });
  it('confirms only after a signed payment result and Inventory confirmation; duplicate events do not allocate again', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    const success = await payment(book.id);
    await publishEvent(success);
    await until(async () => (await row(book.id)).state === 'CONFIRMING', 'paid result');
    assert.equal((await step(book.id)).state, 'CONFIRMED');
    assert.equal(
      (await source.inventoryHold.findUnique({ where: { bookingId: book.id } })).status,
      'CONFIRMED',
    );
    const repeated = sign({ ...success, id: randomUUID() }, settings.paymentEventSecret);
    await publishEvent(success);
    await publishEvent(repeated);
    await until(
      () => prisma.processedEvent.findUnique({ where: { eventId: repeated.id } }),
      'duplicate payment processing',
    );
    assert.equal(
      await source.seatAllocation.count({ where: { bookingId: book.id, status: 'BOOKED' } }),
      1,
    );
  });
  it('releases all held seats when payment fails', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    await handler.payment(await payment(book.id, 'payment.failed'));
    assert.equal((await step(book.id)).state, 'CANCELLED');
    assert.equal(
      await source.seatAllocation.count({ where: { bookingId: book.id, status: 'HELD' } }),
      0,
    );
  });
  it('times out without a Payment Service and refunds a later successful charge only after refund acknowledgement', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    clock += 301000;
    assert.equal((await step(book.id)).state, 'CANCELLED');
    await handler.payment(await payment(book.id));
    assert.equal((await step(book.id)).state, 'REFUND_PENDING');
    assert.equal((await row(book.id)).paymentState, 'REFUND_PENDING');
    assert.ok(
      await prisma.bookingOutboxEvent.findUnique({ where: { dedupeKey: book.id + ':refund' } }),
    );
    await handler.payment(await payment(book.id, 'payment.refunded'));
    assert.equal((await row(book.id)).paymentState, 'REFUNDED');
    assert.equal((await row(book.id)).state, 'CANCELLED');
    await handler.payment(await payment(book.id));
    assert.equal((await row(book.id)).paymentState, 'REFUNDED');
  });
  it('compensates an expired hold after successful payment rather than issuing a confirmed booking', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    clock += 301000;
    await handler.payment(await payment(book.id));
    const result = await step(book.id);
    assert.equal(result.state, 'REFUND_PENDING');
    assert.equal(
      await source.seatAllocation.count({ where: { bookingId: book.id, status: 'BOOKED' } }),
      0,
    );
    assert.equal(
      await prisma.bookingTransition.count({ where: { bookingId: book.id, toState: 'CONFIRMED' } }),
      0,
    );
  });
  it('records release-before-create so a delayed reservation cannot leak seats', async () => {
    const g = await setup();
    const book = await create(g);

    await store.cancel(book.passengers ? (await row(book.id)).userId : randomUUID(), book.id, {
      expectedRevision: book.revision,
    });
    await step(book.id);
    const original = await row(book.id);

    const hold = await client.hold(book.id, {
      userId: original.userId,
      runId: original.runId,
      fromSequence: 1,
      toSequence: 3,
      classCode: 'SL',
      quantity: 1,
      deadlineAt: original.deadlineAt.toISOString(),
    });

    assert.equal(hold.status, 'RELEASED');
    assert.equal(await source.seatAllocation.count({ where: { bookingId: book.id } }), 0);
  });
  it('survives a lost hold response and reuses the same reservation after restart', async () => {
    const g = await setup();
    const book = await create(g);

    let lost = true;

    const unreliable = {
      ...client,
      hold: async (...args) => {
        const value = await client.hold(...args);
        if (lost) {
          lost = false;
          throw new Error('Lost response');
        }

        return value;
      },
    };

    const worker = createSaga({ prisma, inventory: unreliable, config: settings, logger, now });
    assert.equal((await step(book.id, worker)).state, 'RESERVING');
    assert.equal(await source.inventoryHold.count({ where: { bookingId: book.id } }), 1);
    assert.equal((await step(book.id)).state, 'AWAITING_PAYMENT');
    assert.equal(await source.seatAllocation.count({ where: { bookingId: book.id } }), 1);
  });
  it('recovers a lost confirmation response even after the original hold deadline passes', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    await handler.payment(await payment(book.id));
    let lost = true;

    const unreliable = {
      ...client,
      confirm: async (...args) => {
        const value = await client.confirm(...args);
        if (lost) {
          lost = false;
          throw new Error('Lost acknowledgement');
        }

        return value;
      },
    };

    assert.equal(
      (
        await step(
          book.id,
          createSaga({ prisma, inventory: unreliable, config: settings, logger, now }),
        )
      ).state,
      'CONFIRMING',
    );
    clock += 301000;
    assert.equal((await step(book.id)).state, 'CONFIRMED');
  });
  it('keeps compensation pending while Inventory is down and resumes safely', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    const original = await row(book.id);
    await store.cancel(original.userId, book.id, { expectedRevision: original.revision });

    const worker = createSaga({
      prisma,
      inventory: {
        ...client,
        release: async () => {
          throw new Error('Inventory down');
        },
      },
      config: settings,
      logger,
      now,
    });

    assert.equal((await step(book.id, worker)).state, 'COMPENSATING');
    assert.equal(
      await source.seatAllocation.count({ where: { bookingId: book.id, status: 'HELD' } }),
      1,
    );
    assert.equal((await step(book.id)).state, 'CANCELLED');
  });
  it('persists timeout compensation intent before a failing release call', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    clock += 301000;

    const worker = createSaga({
      prisma,
      inventory: {
        ...client,
        release: async () => {
          throw new Error('Inventory down');
        },
      },
      config: settings,
      logger,
      now,
    });

    const result = await step(book.id, worker);
    assert.equal(result.state, 'COMPENSATING');
    assert.equal(result.failureCode, 'PAYMENT_TIMEOUT');
    assert.equal((await step(book.id)).state, 'CANCELLED');
  });
  it('resends the same refund command ID while waiting and does not falsely mark money refunded', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    await handler.payment(await payment(book.id));
    await step(book.id);
    const paid = await row(book.id);
    await store.cancel(paid.userId, paid.id, { expectedRevision: paid.revision });
    await step(book.id);

    const refund = await prisma.bookingOutboxEvent.findUniqueOrThrow({
      where: { dedupeKey: book.id + ':refund' },
    });

    await prisma.bookingOutboxEvent.update({
      where: { id: refund.id },
      data: { publishedAt: new Date(+now() - 31000) },
    });
    await step(book.id);
    assert.equal(refund.payload.data.deadlineAt, null);
    await assert.rejects(
      handler.payment(await payment(book.id, 'payment.refunded', { paymentReference: null })),
      (error) => error.code === 'REFUND_REFERENCE_MISMATCH',
    );
    assert.equal(
      (await prisma.bookingOutboxEvent.findUnique({ where: { id: refund.id } })).publishedAt,
      null,
    );
    assert.equal(
      await prisma.bookingOutboxEvent.count({ where: { dedupeKey: book.id + ':refund' } }),
      1,
    );
    assert.equal((await row(book.id)).state, 'REFUND_PENDING');
  });
  it('reacts to Inventory cancellation events without cancelling another run', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    await handler.payment(await payment(book.id));
    await step(book.id);
    const current = await source.trainRun.findUnique({ where: { id: g.run.id } });
    await createRunService({ prisma: source, now }).cancel(
      g.run.id,
      { expectedRevision: current.revision, reason: 'Run cancelled in test' },
      { userId: randomUUID() },
    );
    const run = await source.trainRun.findUnique({ where: { id: g.run.id } });
    for (const event of await snapshotsForRun(source, run, now())) {
      await producer.send({
        topic: inventoryTopic,
        messages: [{ key: run.id, value: JSON.stringify(event) }],
      });
    }

    await until(async () => (await row(book.id)).state === 'COMPENSATING', 'run cancelled');
    assert.equal((await step(book.id)).state, 'REFUND_PENDING');
  });
  it('requires signed matching payment evidence, dead-letters poison events, and retries database outages', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    const wrong = await payment(book.id, 'payment.succeeded', { amountPaise: 1 });
    await publishEvent(wrong);
    await until(() => dead.some((row) => row.eventId === wrong.id), 'mismatch DLQ');
    assert.equal(Object.hasOwn(dead[0], 'data'), false);
    const forged = await payment(book.id);
    forged.signature = '0'.repeat(64);
    await publishEvent(forged);
    await until(() => dead.some((row) => row.eventId === forged.id), 'signature DLQ');
    assert.equal((await row(book.id)).state, 'AWAITING_PAYMENT');
    const success = await payment(book.id);
    offline = true;
    try {
      await publishEvent(success);
      await until(() => failed > 0, 'DB outage');
      assert.equal((await row(book.id)).state, 'AWAITING_PAYMENT');
    } finally {
      offline = false;
    }

    await until(async () => (await row(book.id)).state === 'CONFIRMING', 'DB recovered');
    assert.equal((await step(book.id)).state, 'CONFIRMED');
  });
  it('publishes stable payment commands with retry/acknowledgement and contains no passenger details', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    let failing = true;

    const publisher = createPublisher({
      prisma,
      logger,
      now,
      send: async (event, key) => {
        if (failing) throw new Error('Broker down');
        assert.ok(verify(event, settings.paymentEventSecret));
        assert.equal(JSON.stringify(event).includes('Test Traveller'), false);
        await producer.send({
          topic: outputTopic,
          acks: -1,
          messages: [{ key, value: JSON.stringify(event) }],
        });
      },
    });

    await publisher.run({ limit: 1000 });
    assert.ok(await prisma.bookingOutboxEvent.count({ where: { attempts: { gt: 0 } } }));
    failing = false;
    await prisma.bookingOutboxEvent.updateMany({
      where: { publishedAt: null },
      data: { nextAttemptAt: now() },
    });
    await publisher.run({ limit: 1000 });
    await until(() => output.some((event) => event.data.bookingId === book.id), 'payment command');
  });
  it('cancels and refunds a deleted account without touching departed journeys or other users', async () => {
    const g = await setup();
    const userId = randomUUID();

    const mine = await create(g, {}, userId);
    await step(mine.id);
    await handler.payment(await payment(mine.id));
    assert.equal((await step(mine.id)).state, 'CONFIRMED');

    const held = await create(g, {}, userId);
    const other = await create(await setup());

    await step(held.id);
    await step(other.id);
    const url = base + '/internal/users/' + userId + '/cancel-bookings';
    let response = await fetch(url, { method: 'POST' });
    assert.equal(response.status, 403);
    await response.text();
    assert.equal((await row(mine.id)).state, 'CONFIRMED');

    const boarding = Date.parse((await row(mine.id)).journey.boardingAt);
    const start = clock;

    clock = boarding;
    assert.deepEqual(await store.cancelAllForUser(userId), { cancelled: 1 });
    assert.equal((await row(mine.id)).state, 'CONFIRMED');
    clock = start;
    response = await fetch(url, {
      method: 'POST',
      headers: { 'X-Gateway-Key': settings.gatewaySharedSecret },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { cancelled: 1 });
    assert.deepEqual(await store.cancelAllForUser(userId), { cancelled: 0 });
    assert.equal((await step(mine.id)).state, 'REFUND_PENDING');
    await handler.payment(await payment(mine.id, 'payment.refunded'));
    assert.equal((await row(mine.id)).state, 'CANCELLED');
    assert.equal((await row(mine.id)).paymentState, 'REFUNDED');
    assert.equal((await step(held.id)).state, 'CANCELLED');
    assert.equal((await row(other.id)).state, 'AWAITING_PAYMENT');
    assert.equal(
      await source.seatAllocation.count({
        where: { bookingId: { in: [mine.id, held.id] }, status: { in: ['HELD', 'BOOKED'] } },
      }),
      0,
    );
  });
  it('stops retrying emails for a deleted user but keeps retrying other failures', async () => {
    const g = await setup();
    const book = await create(g);

    await step(book.id);
    await handler.payment(await payment(book.id));
    await step(book.id);
    await prisma.bookingNotificationJob.updateMany({
      where: { bookingId: { not: book.id }, completedAt: null },
      data: { completedAt: now() },
    });
    await prisma.bookingNotificationJob.updateMany({
      where: { bookingId: book.id },
      data: { nextAttemptAt: now() },
    });

    const job = () =>
      prisma.bookingNotificationJob.findFirstOrThrow({ where: { bookingId: book.id } });
    const reply = (status, data) =>
      createNotifications({
        prisma,
        config: settings,
        now,
        fetcher: async () => new Response(JSON.stringify(data), { status }),
      });

    await reply(404, { error: { message: 'Route not found' } }).run();
    assert.equal((await job()).completedAt, null);
    assert.equal((await job()).attempts, 1);
    clock += 6000;
    await reply(404, { error: { code: 'USER_NOT_FOUND' } }).run();
    assert.ok((await job()).completedAt);
    assert.equal(
      await prisma.bookingOutboxEvent.count({
        where: {
          bookingId: book.id,
          payload: { path: ['type'], equals: 'booking.confirmed.requested' },
        },
      }),
      0,
    );
  });
  it('enforces owner isolation, gateway trust, idempotency, and no frontend payment-success endpoint', async () => {
    const g = await setup();
    const userId = randomUUID();

    const bodyValue = body(g);
    let response = await fetch(base + '/api/v1/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyValue),
    });
    assert.equal(response.status, 403);
    await response.text();

    const headers = {
      'Content-Type': 'application/json',
      'X-Gateway-Key': settings.gatewaySharedSecret,
      'X-User-ID': userId,
      'X-Session-ID': randomUUID(),
      'Idempotency-Key': randomUUID(),
    };

    response = await fetch(base + '/api/v1/bookings', {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyValue),
    });
    assert.equal(response.status, 202);
    const created = await response.json();
    response = await fetch(base + '/api/v1/bookings/' + created.data.id, {
      headers: { ...headers, 'X-User-ID': randomUUID() },
    });
    assert.equal(response.status, 404);
    await response.text();
    response = await fetch(sourceUrl + '/internal/bookings/' + created.data.id + '/hold', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 403);
    await response.text();
    response = await fetch(base + '/api/v1/bookings/' + created.data.id + '/pay', {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(response.status, 404);
    await response.text();
  });
});
