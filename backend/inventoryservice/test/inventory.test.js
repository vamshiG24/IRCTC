const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { describe, it, before, after, beforeEach } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.GATEWAY_SHARED_SECRET = randomBytes(40).toString('hex');
process.env.CATALOG_SYNC_SECRET = randomBytes(40).toString('hex');
const config = require('../config');
if (!/^\/irctc_inventory_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname)) {
  throw new Error('Use an isolated irctc_inventory_test_<hex> database');
}

const prisma = require('../config/prisma');
const kafka = require('../config/kafka');
const { fixture, event } = require('./fixtures');
const { validateEvent } = require('../services/catalogValidation');
const { createCatalogStore } = require('../services/catalog');
const { createMaterializer } = require('../services/materializer');
const { createAvailability } = require('../services/availability');
const { createRunService } = require('../services/runs');
const { createOutboxPublisher } = require('../services/outbox');
const { createCatalogConsumer } = require('../consumers/catalog');
const { createCatalogSync } = require('../services/catalogSync');
const { createApp } = require('../app');
const { createTopics } = require('../../shared/test/createTopics');
const warnings = [];

const logger = {
  info() {},
  error() {},
  warn(message, data) {
    warnings.push({ message, ...data });
  },
};

describe(
  'inventory database, segment availability, and Kafka recovery',
  { timeout: 180000 },
  () => {
    let clock;
    const now = () => new Date(clock);
    const settings = { ...config, windowDays: 7 };
    const projection = createCatalogStore({ prisma, config: settings, now });
    const worker = createMaterializer({ prisma, logger, now });
    const queries = createAvailability({ prisma, now });
    const runs = createRunService({ prisma, now });
    const topic = 'irctc-inventory-test-' + randomUUID();
    const dlq = 'irctc-inventory-dlq-test-' + randomUUID();
    const output = 'irctc-inventory-output-test-' + randomUUID();
    const groupId = 'irctc-inventory-test-' + randomUUID();
    const readerGroup = 'irctc-inventory-reader-' + randomUUID();
    const admin = kafka.admin();
    const producer = kafka.producer({ allowAutoTopicCreation: false });
    const reader = kafka.consumer({ groupId: readerGroup });
    let offline = false;
    let failures = 0;
    const messages = [];
    let server;
    let base;

    const consumer = createCatalogConsumer({
      kafka,
      config: { ...settings, catalogTopic: topic, dlqTopic: dlq, kafkaGroupId: groupId },
      logger,
      projection: {
        apply: async (value) => {
          if (offline) {
            failures++;
            throw new Error('Database unavailable');
          }

          return projection.apply(value);
        },
      },
    });

    async function until(predicate, label) {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        if (await predicate()) return;
        await delay(30);
      }

      throw new Error('Timed out: ' + label);
    }

    async function drain() {
      for (let n = 0; await prisma.inventoryJob.count(); n++) {
        if (n > 50) throw new Error('Jobs failed: ' + JSON.stringify(warnings));
        await worker.run({ limit: 100 });
      }
    }

    const apply = (type, data, verb) => projection.apply(validateEvent(event(type, data, verb)));

    async function setup() {
      const value = fixture();
      await apply('SCHEDULE', value.schedule, 'published');
      await drain();
      value.run = await prisma.trainRun.findUniqueOrThrow({
        where: {
          scheduleId_originDate: {
            scheduleId: value.schedule.id,
            originDate: new Date('2030-01-07'),
          },
        },
      });
      value.seats = await prisma.seatInventory.findMany({
        where: { runId: value.run.id },
        orderBy: [{ coachCode: 'asc' }, { seatNumber: 'asc' }],
      });
      return value;
    }

    const input = (g) => ({
      scheduleId: g.schedule.id,
      originDate: '2030-01-07',
      fromSequence: 1,
      toSequence: 3,
    });

    async function allocation(g, seat, from, to, status = 'BOOKED', extra = {}) {
      return prisma.seatAllocation.create({
        data: {
          runId: g.run.id,
          seatId: seat.id,
          fromSequence: from,
          toSequence: to,
          status,
          userId: randomUUID(),
          ...(status === 'HELD' ? { expiresAt: new Date(clock + 60000) } : {}),
          ...extra,
        },
      });
    }

    beforeEach(() => {
      clock = Date.parse('2030-01-06T12:00:00Z');
    });
    before(async () => {
      clock = Date.parse('2030-01-06T12:00:00Z');
      await prisma.$queryRaw`SELECT 1`;
      await admin.connect();
      await createTopics(
        admin,
        [topic, dlq, output].map((topic) => ({
          topic,
          numPartitions: 1,
          replicationFactor: 1,
        })),
      );
      await producer.connect();
      await reader.connect();
      await reader.subscribe({ topics: [dlq, output], fromBeginning: true });
      await reader.run({
        eachMessage: async (value) =>
          messages.push({ topic: value.topic, value: JSON.parse(value.message.value.toString()) }),
      });
      await consumer.start();
      await until(() => consumer.state.ready, 'consumer readiness');
      server = createApp({
        config: settings,
        logger,
        runtime: { ready: async () => true, availability: queries, runs },
      }).listen(0);
      await new Promise((resolve) => server.once('listening', resolve));
      base = 'http://localhost:' + server.address().port;
    });
    after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
      await consumer.stop();
      await reader.stop();
      await reader.disconnect();
      await producer.disconnect();
      await admin.deleteGroups([groupId, readerGroup]);
      await admin.deleteTopics({ topics: [topic, dlq, output] });
      await admin.disconnect();
      await prisma.$disconnect();
    });
    it('creates dated runs with stable coach/seat layouts and an atomic outbox event', async () => {
      const g = fixture();
      await apply('SCHEDULE', g.schedule, 'published');
      assert.equal(await prisma.trainRun.count({ where: { scheduleId: g.schedule.id } }), 0);
      await assert.rejects(queries.availability(input(g)), (error) => error.statusCode === 503);
      await drain();
      const result = (await queries.availability(input(g))).data;
      assert.equal(result.originDate, '2030-01-07');
      assert.equal(result.from.departureAt.toISOString(), '2030-01-07T18:00:00.000Z');
      assert.equal(result.to.arrivalAt.toISOString(), '2030-01-07T22:00:00.000Z');
      assert.deepEqual(
        result.classes.map((row) => [row.classCode, row.total, row.available]),
        [
          ['3A', 1, 1],
          ['SL', 2, 2],
        ],
      );
      assert.equal(await prisma.seatInventory.count({ where: { runId: result.runId } }), 4);
      assert.equal(await prisma.inventoryOutboxEvent.count({ where: { runId: result.runId } }), 2);
      await assert.rejects(
        queries.availability({ ...input(g), originDate: '2030-01-08' }),
        (error) => error.statusCode === 404,
      );
    });
    it('deduplicates concurrent delivery and ignores older catalogue revisions', async () => {
      const g = fixture();
      const value = validateEvent(event('SCHEDULE', g.schedule, 'published'));
      const result = await Promise.all([projection.apply(value), projection.apply(value)]);
      assert.deepEqual(result.map((row) => row.status).sort(), ['accepted', 'duplicate']);
      await drain();

      const seats = await prisma.seatInventory.findMany({
        where: { run: { scheduleId: g.schedule.id } },
        select: { id: true },
      });

      assert.equal(
        (await apply('SCHEDULE', { ...g.schedule, revision: 1 }, 'published')).status,
        'stale',
      );
      await drain();
      assert.deepEqual(
        await prisma.seatInventory.findMany({
          where: { run: { scheduleId: g.schedule.id } },
          select: { id: true },
        }),
        seats,
      );
    });
    it('counts overlapping seat occupancy correctly while allowing adjacent segments', async () => {
      const g = await setup();
      const seat = g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === '1');
      const other = g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === '2');
      await allocation(g, seat, 1, 2);
      await allocation(g, seat, 2, 3);
      await allocation(g, other, 2, 3, 'HELD');
      let sl = (await queries.availability(input(g))).data.classes.find(
        (row) => row.classCode === 'SL',
      );
      assert.deepEqual(
        [sl.total, sl.locked, sl.booked, sl.occupied, sl.available],
        [2, 1, 1, 2, 0],
      );
      sl = (await queries.availability({ ...input(g), toSequence: 2 })).data.classes.find(
        (row) => row.classCode === 'SL',
      );
      assert.equal(sl.available, 1);
      await assert.rejects(allocation(g, seat, 1, 3));
    });
    it('enforces cross-run seat identities, valid stops, bookable seats, and concurrent overlap constraints', async () => {
      const g = await setup();
      const seat = g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === '1');

      const result = await Promise.allSettled([
        allocation(g, seat, 1, 3),
        allocation(g, seat, 1, 3),
      ]);

      assert.equal(result.filter((row) => row.status === 'fulfilled').length, 1);
      await assert.rejects(
        allocation(
          g,
          g.seats.find((row) => !row.isBookable),
          1,
          3,
        ),
      );
      await assert.rejects(allocation(g, g.seats[0], 1, 4));
      const other = await setup();
      await assert.rejects(allocation(other, seat, 1, 3));
      await assert.rejects(allocation(g, g.seats[0], 1, 3, 'HELD', { expiresAt: null }));
    });
    it('does not double-subtract a seat that is booked and held on different portions of the journey', async () => {
      const g = await setup();
      const seat = g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === '1');
      await allocation(g, seat, 1, 2);
      await allocation(g, seat, 2, 3, 'HELD');

      const sl = (await queries.availability(input(g))).data.classes.find(
        (row) => row.classCode === 'SL',
      );

      assert.deepEqual([sl.booked, sl.locked, sl.occupied, sl.available], [1, 1, 1, 1]);
    });
    it('expires holds without releasing confirmed bookings and emits a new availability revision', async () => {
      const g = await setup();
      const held = await allocation(g, g.seats[0], 1, 3, 'HELD');

      const booked = await allocation(
        g,
        g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === '1'),
        1,
        3,
      );

      clock += 120000;
      await runs.expire();
      assert.equal(
        (await prisma.seatAllocation.findUnique({ where: { id: held.id } })).status,
        'EXPIRED',
      );
      assert.equal(
        (await prisma.seatAllocation.findUnique({ where: { id: booked.id } })).status,
        'BOOKED',
      );
      assert.equal((await prisma.trainRun.findUnique({ where: { id: g.run.id } })).revision, 2);
      assert.equal(await prisma.inventoryOutboxEvent.count({ where: { runId: g.run.id } }), 4);
    });
    it('suspends archived schedules and deactivated stations without replacing seats or allocations', async () => {
      const g = await setup();
      const original = g.seats.map((row) => row.id).sort();
      await allocation(g, g.seats[0], 1, 3);
      await apply('STATION', { ...g.stations[0], revision: 3, isActive: false }, 'deactivated');
      await assert.rejects(queries.availability(input(g)), (error) => error.statusCode === 503);
      await drain();
      assert.equal((await queries.availability(input(g))).data.status, 'SUSPENDED');
      await apply(
        'STATION',
        { ...g.stations[0], revision: 4, code: 'N' + randomBytes(3).toString('hex').toUpperCase() },
        'updated',
      );
      await drain();
      assert.equal((await queries.availability(input(g))).data.status, 'OPEN');
      await apply('SCHEDULE', { ...g.schedule, revision: 3, status: 'ARCHIVED' }, 'archived');
      await drain();
      const value = (await queries.availability(input(g))).data;
      assert.equal(value.saleOpen, false);
      assert.ok(value.classes.every((row) => row.available === 0));
      assert.deepEqual(
        (await prisma.seatInventory.findMany({ where: { runId: g.run.id } }))
          .map((row) => row.id)
          .sort(),
        original,
      );
      assert.equal(await prisma.seatAllocation.count({ where: { runId: g.run.id } }), 1);
    });
    it('cancels only the selected future run, audits it, and never reopens it on catalogue replay', async () => {
      const g = await setup();
      const actor = { userId: randomUUID(), requestId: randomUUID() };
      await assert.rejects(
        runs.cancel(g.run.id, { expectedRevision: 9, reason: 'Test cancellation' }, actor),
        (error) => error.statusCode === 409,
      );
      await runs.cancel(g.run.id, { expectedRevision: 1, reason: 'Test cancellation' }, actor);
      await apply('TRAIN', { ...g.train, revision: 2, name: 'Renamed' }, 'updated');
      await drain();
      assert.equal((await queries.availability(input(g))).data.status, 'CANCELLED');
      assert.equal(await prisma.inventoryAuditLog.count({ where: { runId: g.run.id } }), 1);
      await assert.rejects(allocation(g, g.seats[0], 1, 3));
      await assert.rejects(prisma.inventoryAuditLog.deleteMany({ where: { runId: g.run.id } }));
    });
    it('rolls the operating date window forward without recreating existing runs', async () => {
      const g = await setup();
      const original = g.run.id;
      clock = Date.parse('2030-01-13T12:00:00Z');
      await projection.rollWindow();
      await drain();
      assert.ok(
        await prisma.trainRun.findUnique({
          where: {
            scheduleId_originDate: {
              scheduleId: g.schedule.id,
              originDate: new Date('2030-01-14'),
            },
          },
        }),
      );
      assert.equal((await prisma.trainRun.findUnique({ where: { id: original } })).id, original);
    });
    it('rejects structural changes and deletion of published schedules while permitting metadata refresh', async () => {
      const g = await setup();
      await assert.rejects(
        apply(
          'SCHEDULE',
          { ...g.schedule, revision: 3, originDepartureTime: '12:00:00' },
          'published',
        ),
        (error) => error.code === 'IMMUTABLE_INVENTORY_SCHEDULE_CHANGED',
      );
      await assert.rejects(
        apply('SCHEDULE', { id: g.schedule.id, revision: 3, deleted: true }, 'deleted'),
        (error) => error.code === 'IMMUTABLE_INVENTORY_SCHEDULE_CHANGED',
      );
      assert.equal(
        (
          await prisma.catalogEntity.findUnique({
            where: { entityType_entityId: { entityType: 'SCHEDULE', entityId: g.schedule.id } },
          })
        ).sourceRevision,
        2,
      );
    });
    it('preserves initialization atomicity and retries failed durable jobs', async () => {
      const g = fixture();
      await apply('SCHEDULE', g.schedule, 'published');
      let fail = true;

      const broken = {
        ...prisma,
        $transaction: (fn) =>
          prisma.$transaction(
            (db) =>
              fn(
                new Proxy(db, {
                  get(target, property) {
                    if (property === 'seatInventory') {
                      return {
                        ...target.seatInventory,
                        createMany: async (args) => {
                          if (fail) {
                            fail = false;
                            throw new Error('Temporary failure');
                          }

                          return target.seatInventory.createMany(args);
                        },
                      };
                    }

                    return target[property];
                  },
                }),
              ),
            { timeout: 30000 },
          ),
      };

      await createMaterializer({ prisma: broken, logger, now }).run({ limit: 1 });
      assert.equal(await prisma.trainRun.count({ where: { scheduleId: g.schedule.id } }), 0);
      assert.equal(
        (await prisma.inventoryJob.findFirst({ where: { scheduleId: g.schedule.id } })).attempts,
        1,
      );
      await prisma.inventoryJob.updateMany({
        where: { scheduleId: g.schedule.id },
        data: { nextAttemptAt: new Date() },
      });
      await drain();
      assert.equal(await prisma.trainRun.count({ where: { scheduleId: g.schedule.id } }), 1);
    });
    it('retries outbox failures in order and publishes stable IDs after ambiguous acknowledgements', async () => {
      const g = await setup();
      let fail = true;
      const sent = [];

      const publisher = createOutboxPublisher({
        prisma,
        logger,
        send: async (event) => {
          if (fail) throw new Error('Broker unavailable');
          sent.push(event);
        },
      });

      await publisher.publishPending({ limit: 500 });
      assert.ok(
        await prisma.inventoryOutboxEvent.count({
          where: { attempts: { gt: 0 }, publishedAt: null },
        }),
      );
      fail = false;
      await prisma.inventoryOutboxEvent.updateMany({
        where: { publishedAt: null },
        data: { nextAttemptAt: new Date() },
      });
      await publisher.publishPending({ limit: 500 });
      assert.ok(sent.some((event) => event.data.runId === g.run.id));
      const h = await setup();
      let broken = true;
      const ids = [];

      const wrapped = {
        ...prisma,
        $transaction: (fn) =>
          prisma.$transaction(
            (db) =>
              fn(
                new Proxy(db, {
                  get(target, property) {
                    if (property === 'inventoryOutboxEvent') {
                      return {
                        ...target.inventoryOutboxEvent,
                        update: async (args) => {
                          if (broken && args.data.publishedAt) {
                            broken = false;
                            throw new Error('Lost database write');
                          }

                          return target.inventoryOutboxEvent.update(args);
                        },
                      };
                    }

                    return target[property];
                  },
                }),
              ),
            { timeout: 30000 },
          ),
      };
      const ambiguous = createOutboxPublisher({
        prisma: wrapped,
        logger,
        send: async (event) => ids.push(event.id),
      });

      await assert.rejects(ambiguous.publishPending());
      await ambiguous.publishPending();
      assert.equal(ids[0], ids[1]);
      assert.equal(
        await prisma.inventoryOutboxEvent.count({ where: { runId: h.run.id, publishedAt: null } }),
        0,
      );
    });
    it('commits Kafka only after durable work, dead-letters invalid messages, and recovers a database outage', async () => {
      const g = fixture();
      const value = event('SCHEDULE', g.schedule, 'published');
      await producer.send({
        topic,
        messages: [{ value: JSON.stringify(value) }, { value: JSON.stringify(value) }],
      });
      await until(
        () => prisma.processedEvent.findUnique({ where: { eventId: value.id } }),
        'processed event',
      );
      assert.ok(await prisma.inventoryJob.count({ where: { scheduleId: g.schedule.id } }));
      await until(async () => {
        const [end] = await admin.fetchTopicOffsets(topic);
        const [offset] = await admin.fetchOffsets({ groupId, topics: [topic] });
        return offset.partitions[0].offset === end.offset;
      }, 'committed offset');
      await producer.send({ topic, messages: [{ value: '{invalid' }] });
      await until(() => messages.some((row) => row.topic === dlq), 'DLQ');
      const dead = messages.find((row) => row.topic === dlq).value;
      assert.equal(Object.hasOwn(dead, 'data'), false);
      const next = event('STATION', fixture().stations[0]);
      offline = true;
      try {
        await producer.send({ topic, messages: [{ value: JSON.stringify(next) }] });
        await until(() => failures > 0, 'database failure');
        assert.equal(await prisma.processedEvent.findUnique({ where: { eventId: next.id } }), null);
      } finally {
        offline = false;
      }

      await until(
        () => prisma.processedEvent.findUnique({ where: { eventId: next.id } }),
        'database recovery',
      );
      await drain();

      const publisher = createOutboxPublisher({
        prisma,
        logger,
        send: (value, key) =>
          producer.send({
            topic: output,
            acks: -1,
            messages: [{ key, value: JSON.stringify(value) }],
          }),
      });

      await publisher.publishPending({ limit: 500 });
      await until(
        () =>
          messages.some(
            (row) => row.topic === output && row.value.type === 'seat.availability.updated',
          ),
        'availability event',
      );
    });
    it('bootstraps snapshots, checks internal credentials, and exposes only gateway-trusted availability APIs', async () => {
      const g = fixture();

      const pages = {
        stations: g.stations.map((row) => event('STATION', row)),
        trains: [event('TRAIN', g.train)],
        schedules: [event('SCHEDULE', g.schedule, 'published')],
      };

      let calls = 0;

      const sync = createCatalogSync({
        prisma,
        projection,
        config: settings,
        logger,
        fetcher: async (url, options) => {
          assert.equal(options.headers['X-Catalog-Sync-Key'], settings.catalogSyncSecret);
          calls++;
          return new Response(
            JSON.stringify({
              events: pages[new URL(url).searchParams.get('resource')],
              nextCursor: null,
            }),
          );
        },
      });

      await sync.sync();
      await drain();
      assert.equal(calls, 3);
      assert.equal(await projection.initialized(), true);
      const url = base + '/api/v1/inventory/availability?' + new URLSearchParams(input(g));
      let response = await fetch(url);
      assert.equal(response.status, 403);
      await response.text();
      const headers = { 'X-Gateway-Key': settings.gatewaySharedSecret };
      response = await fetch(url, { headers });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.data.classes[0].total, 1);
      response = await fetch(base + '/api/v1/inventory/runs/' + result.data.runId + '/cancel', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: 1, reason: 'Test cancellation' }),
      });
      assert.equal(response.status, 401);
      await response.text();
      response = await fetch(url.replace('toSequence=3', 'toSequence=1'), { headers });
      assert.equal(response.status, 400);
      await response.text();
    });
  },
);
