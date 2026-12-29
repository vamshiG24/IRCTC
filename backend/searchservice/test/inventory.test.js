const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { describe, it, before, after } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.GATEWAY_SHARED_SECRET = randomBytes(40).toString('hex');
process.env.INVENTORY_SYNC_SECRET = randomBytes(40).toString('hex');
const config = require('../config');
const sourceConfig = require('../../inventoryservice/config');
if (
  !/^\/irctc_search_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname) ||
  !/^\/irctc_inventory_test_[a-f0-9]+$/.test(new URL(sourceConfig.databaseUrl).pathname) ||
  !config.indexPrefix.startsWith('irctc-search-test-')
) {
  throw new Error('Use disposable search/inventory databases and index prefix');
}

const { pool } = require('../config/database');
const { elastic } = require('../config/elasticsearch');
const kafka = require('../config/kafka');
const prisma = require('../../inventoryservice/config/prisma');
const { fixture, event } = require('../../inventoryservice/test/fixtures');
const { createCatalogStore } = require('../../inventoryservice/services/catalog');
const { createMaterializer } = require('../../inventoryservice/services/materializer');
const { createRunService } = require('../../inventoryservice/services/runs');
const { createAvailability } = require('../../inventoryservice/services/availability');

const {
  recordAvailability,
  createOutboxPublisher,
} = require('../../inventoryservice/services/outbox');

const { snapshotsForRun } = require('../../inventoryservice/services/searchSnapshot');
const { createApp } = require('../../inventoryservice/app');
const { createProjectionStore } = require('../services/projectionStore');
const { createIndexStore } = require('../services/indexStore');
const { createIndexer } = require('../services/indexer');
const { validateEvent: catalogEvent } = require('../services/catalogValidation');
const { createSearchQueries } = require('../services/search');
const { createInventoryProjection, validateEvent } = require('../services/inventoryProjection');
const { createInventoryIndex, createInventoryIndexer } = require('../services/inventoryIndex');
const { createInventoryConsumer } = require('../consumers/inventory');
const { createInventorySync } = require('../services/inventorySync');
const { createInventoryReader } = require('../services/inventoryReader');
const { createTopics } = require('../../shared/test/createTopics');
const logger = { info() {}, warn() {}, error() {} };
const clock = new Date('2030-01-06T12:00:00Z');
describe(
  'Inventory -> Kafka -> Search -> Elasticsearch journey counts',
  { timeout: 180000 },
  () => {
    const catalogue = createCatalogStore({
      prisma,
      config: { ...sourceConfig, windowDays: 7 },
      now: () => clock,
    });

    const sourceWorker = createMaterializer({ prisma, logger, now: () => clock });
    const sourceAvailability = createAvailability({ prisma, now: () => clock });
    const projection = createInventoryProjection(pool);
    const index = createInventoryIndex(elastic, config.indexPrefix);
    const indexer = createInventoryIndexer({ pool, index, logger });
    const catalogProjection = createProjectionStore(pool);
    const catalogIndex = createIndexStore(elastic, config.indexPrefix);
    const catalogIndexer = createIndexer({ pool, indexStore: catalogIndex, logger });
    const queries = createSearchQueries(catalogIndex, { now: () => +clock });

    const topic = 'irctc-search-inventory-test-' + randomUUID();
    const dlq = 'irctc-search-inventory-dlq-test-' + randomUUID();
    const group = 'irctc-search-inventory-test-' + randomUUID();
    const readerGroup = 'irctc-search-inventory-reader-' + randomUUID();
    const admin = kafka.admin();
    const producer = kafka.producer({ allowAutoTopicCreation: false });
    const reader = kafka.consumer({ groupId: readerGroup });

    const dead = [];
    let offline = false;
    let failures = 0;
    let server;
    let base;

    const consumer = createInventoryConsumer({
      kafka,
      pool,
      logger,
      config: { ...config, inventoryTopic: topic, inventoryDlqTopic: dlq, inventoryGroupId: group },
      projection: {
        apply: async (value) => {
          if (offline) {
            failures++;
            throw new Error('DB unavailable');
          }

          return projection.apply(value);
        },
      },
    });
    const until = async (fn, label) => {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        if (await fn()) return;
        await delay(30);
      }

      throw new Error('Timed out: ' + label);
    };

    // Indexes everything that is waiting. A newer count can arrive while an older one is being
    // indexed. PostgreSQL then cancels that attempt (code 40001) and the job stays in the queue,
    // so it is tried again, as the real worker does.
    async function drain() {
      const end = Date.now() + 30000;
      while (await projection.pending()) {
        await indexer.run({ limit: 500 }).catch((error) => {
          if (error.code !== '40001') throw error;
        });
        if (Date.now() > end) throw new Error('Inventory jobs did not drain');
      }

      await index.refresh();
    }

    async function setup() {
      const g = fixture();
      await catalogue.apply(catalogEvent(event('SCHEDULE', g.schedule, 'published')));
      for (let n = 0; await prisma.inventoryJob.count(); n++) {
        if (n > 30) throw new Error('Source jobs did not drain');
        await sourceWorker.run({ limit: 100 });
      }

      g.run = await prisma.trainRun.findUniqueOrThrow({
        where: {
          scheduleId_originDate: { scheduleId: g.schedule.id, originDate: new Date('2030-01-07') },
        },
      });
      g.seats = await prisma.seatInventory.findMany({ where: { runId: g.run.id } });
      await catalogProjection.apply(catalogEvent(event('SCHEDULE', g.schedule, 'published')));
      await catalogIndexer.run({ limit: 500 });
      await catalogIndex.refresh();
      return g;
    }

    async function send(value) {
      await producer.send({
        topic,
        acks: -1,
        messages: [{ key: value?.data?.runId || 'test', value: JSON.stringify(value) }],
      });
    }

    async function processed(id) {
      return (
        (await pool.query('SELECT 1 FROM processed_inventory_events WHERE event_id=$1', [id]))
          .rowCount > 0
      );
    }

    async function allocate(g, number, from, to, status = 'BOOKED') {
      const seat = g.seats.find((row) => row.coachCode === 'S1' && row.seatNumber === number);
      await prisma.$transaction(async (db) => {
        await db.seatAllocation.create({
          data: {
            runId: g.run.id,
            seatId: seat.id,
            fromSequence: from,
            toSequence: to,
            status,
            userId: randomUUID(),
            ...(status === 'HELD' ? { expiresAt: new Date(+clock + 60000) } : {}),
          },
        });

        const run = await db.trainRun.update({
          where: { id: g.run.id },
          data: { revision: { increment: 1 } },
        });

        await recordAvailability(db, run, 'TEST_ALLOCATION', clock);
      });
    }

    async function publish() {
      const publisher = createOutboxPublisher({
        prisma,
        logger,
        send: (value, key) =>
          producer.send({ topic, acks: -1, messages: [{ key, value: JSON.stringify(value) }] }),
      });

      await publisher.publishPending({ limit: 1000 });
    }

    async function readyRun(g) {
      await until(
        async () =>
          Number(
            (
              await pool.query(
                'SELECT count(*) AS count FROM inventory_snapshots WHERE run_id=$1',
                [g.run.id],
              )
            ).rows[0].count,
          ) === 2,
        'run projection',
      );
      await drain();
    }

    async function find(g, from = 1, to = 3, extra = {}) {
      return (
        await queries.trains({
          from: g.stations[from - 1].code,
          to: g.stations[to - 1].code,
          date: from === 1 ? '2030-01-07' : '2030-01-08',
          ...extra,
        })
      ).data.find((row) => row.scheduleId === g.schedule.id)?.journeys[0];
    }

    before(async () => {
      await index.ensure();
      await catalogIndex.ensure();
      await admin.connect();
      await createTopics(
        admin,
        [topic, dlq].map((topic) => ({ topic, numPartitions: 1, replicationFactor: 1 })),
      );
      await producer.connect();
      await reader.connect();
      await reader.subscribe({ topic: dlq, fromBeginning: true });
      await reader.run({
        eachMessage: async ({ message }) => dead.push(JSON.parse(message.value.toString())),
      });
      await consumer.start();
      await until(() => consumer.state.ready, 'consumer join');
      server = createApp({
        config: sourceConfig,
        prisma,
        logger,
        runtime: {
          ready: async () => true,
          availability: sourceAvailability,
          runs: createRunService({ prisma, now: () => clock }),
        },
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
      await admin.deleteGroups([group, readerGroup]);
      await admin.deleteTopics({ topics: [topic, dlq] });
      await admin.disconnect();
      await elastic.indices.delete({
        index: [index.name, ...Object.values(catalogIndex.names)].join(','),
        ignore_unavailable: true,
      });
      await elastic.close();
      await pool.end();
      await prisma.$disconnect();
    });
    it('publishes per-class counts and returns exact partial, full, and overnight journey availability', async () => {
      const g = await setup();
      await allocate(g, '1', 1, 2);
      await allocate(g, '2', 2, 3, 'HELD');
      await publish();
      await readyRun(g);
      await until(
        async () =>
          (
            await pool.query(
              'SELECT min(source_revision)::int AS rev FROM inventory_snapshots WHERE run_id=$1',
              [g.run.id],
            )
          ).rows[0].rev === 3,
        'latest revision',
      );
      await drain();
      for (const [from, to] of [
        [1, 2],
        [2, 3],
        [1, 3],
      ]) {
        const journey = await find(g, from, to);
        assert.equal(journey.availability.status, 'CACHED');
        assert.equal(journey.availability.runId, g.run.id);

        const live = (
          await sourceAvailability.availability({
            scheduleId: g.schedule.id,
            originDate: '2030-01-07',
            fromSequence: from,
            toSequence: to,
          })
        ).data;

        for (const value of live.classes) {
          const cached = journey.availability.classes.find(
            (row) => row.classCode === value.classCode,
          );

          for (const key of ['total', 'locked', 'booked', 'occupied', 'available']) {
            assert.equal(cached[key], value[key], key);
          }
        }
      }

      assert.equal(
        (await find(g, 1, 3)).availability.classes.find((row) => row.classCode === 'SL').available,
        0,
      );
      assert.equal(
        (await find(g, 2, 3)).availability.classes.find((row) => row.classCode === 'SL').available,
        1,
      );
      assert.deepEqual(
        (await find(g, 1, 3, { classCode: '3A' })).availability.classes.map((row) => row.classCode),
        ['3A'],
      );

      const [stored] = await prisma.inventoryOutboxEvent.findMany({
        where: { runId: g.run.id },
        take: 1,
      });

      assert.equal(stored.payload.version, 2);
      assert.equal(JSON.stringify(stored.payload).includes('userId'), false);
      assert.equal(JSON.stringify(stored.payload).includes('seatId'), false);
    });
    it('deduplicates event IDs, ignores old revisions and older observations, and accepts fresh equal-revision snapshots', async () => {
      const g = await setup();
      const [value] = await snapshotsForRun(prisma, g.run, clock);
      assert.equal((await projection.apply(value)).status, 'accepted');
      assert.equal((await projection.apply(value)).status, 'duplicate');
      const fresh = structuredClone(value);
      fresh.id = randomUUID();
      fresh.occurredAt = fresh.data.asOf = new Date(+clock + 1000).toISOString();
      assert.equal((await projection.apply(fresh, { snapshot: true })).status, 'accepted');
      assert.equal((await projection.apply({ ...value, id: randomUUID() })).status, 'stale');
      const advanced = structuredClone(fresh);
      advanced.id = randomUUID();
      advanced.data.revision = advanced.aggregate.version = 2;
      assert.equal((await projection.apply(advanced)).status, 'accepted');
      assert.equal((await projection.apply({ ...fresh, id: randomUUID() })).status, 'stale');
      await drain();

      const indexed = await elastic.get({
        index: index.name,
        id: g.run.id + ':' + value.data.classCode,
      });

      assert.equal(indexed._source.revision, 2);
    });
    it('keeps durable jobs through an Elasticsearch outage and rebuilds after index loss', async () => {
      const g = await setup();
      for (const value of await snapshotsForRun(prisma, g.run, clock)) {
        await projection.apply(value);
      }

      await createInventoryIndexer({
        pool,
        logger,
        index: {
          write: async () => {
            throw new Error('Unavailable');
          },
          refresh: async () => {},
        },
      }).run({ limit: 1 });
      assert.ok((await pool.query('SELECT 1 FROM inventory_index_jobs WHERE attempts>0')).rowCount);
      await pool.query('UPDATE inventory_index_jobs SET next_attempt_at=NOW()');
      await drain();
      assert.equal((await find(g)).availability.status, 'CACHED');
      await elastic.indices.delete({ index: index.name });
      assert.equal(await index.ensure(), true);
      await projection.queueAll();
      await drain();
      assert.equal(
        (await find(g)).availability.classes.find((row) => row.classCode === 'SL').available,
        2,
      );
    });
    it('shows unknown and stale inventory as null counts instead of sold out, and respects class hold expiry deadlines', async () => {
      const g = await setup();
      assert.equal((await find(g)).availability.status, 'PENDING');
      assert.equal((await find(g)).availability.classes[0].available, null);
      const values = await snapshotsForRun(prisma, g.run, new Date(+clock - 1000000));
      for (const value of values) await projection.apply(value);
      await drain();
      assert.equal((await find(g)).availability.status, 'STALE');
      await allocate(g, '1', 1, 2, 'HELD');
      const run = await prisma.trainRun.findUnique({ where: { id: g.run.id } });
      for (const value of await snapshotsForRun(prisma, run, clock)) await projection.apply(value);
      await drain();

      const data = [
        {
          scheduleId: g.schedule.id,
          classes: ['SL'],
          journeys: [
            {
              originDate: '2030-01-07',
              from: { stopSequence: 1, departure: '2030-01-07T23:30:00+05:30' },
              to: { stopSequence: 3, arrival: '2030-01-08T03:30:00+05:30' },
            },
          ],
        },
      ];

      await createInventoryReader({
        elastic,
        index: index.name,
        now: () => +clock + 120000,
      }).attach(data);
      assert.equal(data[0].journeys[0].availability.status, 'STALE');
      assert.equal(data[0].journeys[0].availability.classes[0].available, null);
    });
    it('reflects run cancellation with zero sellable counts while preserving other dated runs', async () => {
      const g = await setup();
      await publish();
      await readyRun(g);
      await createRunService({ prisma, now: () => clock }).cancel(
        g.run.id,
        { expectedRevision: 1, reason: 'Test cancellation' },
        { userId: randomUUID() },
      );
      await publish();
      await until(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS count FROM inventory_snapshots WHERE run_id=$1 AND payload->>'status'='CANCELLED'",
              [g.run.id],
            )
          ).rows[0].count === 2,
        'cancelled projection',
      );
      await drain();
      const journey = await find(g);
      assert.equal(journey.availability.status, 'CANCELLED');
      assert.ok(journey.availability.classes.every((row) => row.available === 0));
    });
    it('routes malformed inputs to a safe DLQ, skips legacy full-route messages, and retries database outages', async () => {
      const g = await setup();
      const [value] = await snapshotsForRun(prisma, g.run, clock);
      await send(null);
      await until(() => dead.length > 0, 'invalid envelope');
      assert.equal(Object.hasOwn(dead[0], 'data'), false);
      const corrupt = structuredClone(value);
      corrupt.id = randomUUID();
      corrupt.data.counts = 'bad';
      await send(corrupt);
      await until(() => dead.some((row) => row.eventId === corrupt.id), 'invalid matrix');
      const old = { ...value, id: randomUUID(), version: 1 };
      await send(old);
      await until(() => processed(old.id), 'legacy acknowledgement');
      assert.equal(
        (
          await pool.query('SELECT status FROM processed_inventory_events WHERE event_id=$1', [
            old.id,
          ])
        ).rows[0].status,
        'legacy',
      );
      offline = true;
      try {
        await send(value);
        await until(() => failures > 0, 'database failure');
        assert.equal(await processed(value.id), false);
      } finally {
        offline = false;
      }

      await until(() => processed(value.id), 'database recovery');
      assert.equal(
        dead.some((row) => row.eventId === value.id),
        false,
      );
      await drain();
      const invalid = structuredClone(value);
      invalid.data.runId = randomUUID();
      assert.throws(() => validateEvent(invalid));
    });
    it('bootstraps via the private Inventory API after retention and prevents stale Kafka replay from overwriting it', async () => {
      const g = await setup();
      let response = await fetch(base + '/internal/inventory/snapshot');
      assert.equal(response.status, 403);
      await response.text();

      const sync = createInventorySync({
        pool,
        projection,
        logger,
        config: { ...config, inventoryServiceUrl: base },
      });

      await sync.sync();
      await drain();

      const data = [
        {
          scheduleId: g.schedule.id,
          classes: ['SL', '3A'],
          journeys: [
            {
              originDate: '2030-01-07',
              from: { stopSequence: 1, departure: '2030-01-07T23:30:00+05:30' },
              to: { stopSequence: 3, arrival: '2030-01-08T03:30:00+05:30' },
            },
          ],
        },
      ];

      await createInventoryReader({ elastic, index: index.name }).attach(data);
      assert.equal(data[0].journeys[0].availability.status, 'CACHED');
      assert.equal(data[0].journeys[0].availability.classes[0].available, 2);
      assert.ok(
        (await pool.query("SELECT 1 FROM search_metadata WHERE key='inventory_sync_completed'"))
          .rowCount,
      );
      const [old] = await snapshotsForRun(prisma, g.run, new Date('2020-01-01'));
      assert.equal((await projection.apply(old)).status, 'stale');
    });
  },
);
