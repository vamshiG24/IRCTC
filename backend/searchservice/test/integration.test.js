const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { before, after, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.GATEWAY_SHARED_SECRET = randomBytes(48).toString('hex');
process.env.CATALOG_SYNC_SECRET = randomBytes(48).toString('hex');
process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');
const config = require('../config');
if (
  !/^\/irctc_search_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname) ||
  !config.indexPrefix.startsWith('irctc-search-test-')
) {
  throw new Error('Use an isolated search database and irctc-search-test-* indices');
}

const { pool } = require('../config/database');
const { elastic } = require('../config/elasticsearch');
const kafka = require('../config/kafka');
const { createProjectionStore } = require('../services/projectionStore');
const { createIndexStore } = require('../services/indexStore');
const { createIndexer } = require('../services/indexer');
const { createSearchQueries } = require('../services/search');
const { createCatalogConsumer } = require('../consumers/catalog');
const { createCatalogSync } = require('../services/catalogSync');
const { validateEvent } = require('../services/catalogValidation');
const { createApp } = require('../app');
const sourcePrisma = require('../../adminservice/config/prisma');
const sourceConfig = require('../../adminservice/config');
const { createCatalogService } = require('../../adminservice/services/catalog');
const { createApp: createAdminApp } = require('../../adminservice/app');
const { createApp: createGateway } = require('../../apigateway/app');
const gatewayConfig = require('../../apigateway/config');
const gatewayRedis = require('../../apigateway/config/redis');
const userPrisma = require('../../userservice/config/prisma');
const userConfig = require('../../userservice/config');
const { createSession } = require('../../userservice/utils/tokens');
const userRedis = require('../../userservice/config/redis');
const { createRequire } = require('node:module');
const userRequire = createRequire(require.resolve('../../userservice/package.json'));
const express = userRequire('express');
const jwt = userRequire('jsonwebtoken');
const gatewayContext = require('../../userservice/middleware/gatewayContext');
const internalRoutes = require('../../userservice/routes/internal.route');
const { fixture, event } = require('./fixtures');
const logger = { info() {}, warn() {}, error() {} };
const { cityKey } = require('../services/locations');
const { createTopics } = require('../../shared/test/createTopics');

describe(
  'search projection, real Elasticsearch, Kafka recovery, bootstrap, and gateway',
  { timeout: 180000 },
  () => {
    const projection = createProjectionStore(pool);
    const indexStore = createIndexStore(elastic, config.indexPrefix);
    const indexer = createIndexer({ pool, indexStore, logger });
    const queries = createSearchQueries(indexStore);
    const topic = 'irctc-search-test-' + randomUUID();
    const dlqTopic = 'irctc-search-dlq-test-' + randomUUID();
    const groupId = 'irctc-search-test-' + randomUUID();
    const readerGroup = 'irctc-search-dlq-reader-' + randomUUID();
    const admin = kafka.admin();
    const producer = kafka.producer({ allowAutoTopicCreation: false });
    const reader = kafka.consumer({ groupId: readerGroup, allowAutoTopicCreation: false });
    const failures = [];
    let databaseOffline = false;
    let failedClaims = 0;
    let gatewayApp;
    let servers = [];
    let gatewayUrl;
    let sourceUrl;
    let administrator;
    let ordinary;
    const sessions = [];
    const scope = 'search-gateway-test:' + randomUUID() + ':';
    const previousRequired = userConfig.requireGateway;

    const consumer = createCatalogConsumer({
      kafka,
      config: { ...config, catalogTopic: topic, dlqTopic, kafkaGroupId: groupId },
      logger,
      projection: {
        apply: async (value) => {
          if (databaseOffline) {
            failedClaims++;
            throw new Error('DB unavailable');
          }

          return projection.apply(value);
        },
      },
    });

    async function listen(app) {
      const server = app.listen(0);
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      servers.push(server);
      return 'http://localhost:' + server.address().port;
    }

    async function until(predicate, label) {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        if (await predicate()) return;
        await delay(30);
      }

      throw new Error('Timed out: ' + label);
    }

    async function drain() {
      const end = Date.now() + 30000;
      while (await projection.pending()) {
        // PostgreSQL cancels an attempt (code 40001) when newer data arrives at the same moment.
        // The job stays in the queue, so it is tried again, as the real worker does.
        await indexer.run({ limit: 500 }).catch((error) => {
          if (error.code !== '40001') throw error;
        });
        if (Date.now() > end) throw new Error('Index jobs did not drain');
      }

      await indexStore.refresh();
    }

    const unique = () => fixture({ suffix: randomBytes(2).toString('hex').toUpperCase() });

    async function apply(type, data, verb) {
      return projection.apply(validateEvent(event(type, data, verb)));
    }

    async function send(input) {
      await producer.send({
        topic,
        acks: -1,
        messages: [
          { key: input.aggregate?.type + ':' + input.aggregate?.id, value: JSON.stringify(input) },
        ],
      });
    }

    async function processed(id) {
      return Boolean(
        (await pool.query('SELECT 1 FROM processed_events WHERE event_id=$1', [id])).rowCount,
      );
    }

    before(async () => {
      await pool.query('SELECT event_id FROM processed_events LIMIT 0');
      await indexStore.ensure();
      await admin.connect();
      await createTopics(
        admin,
        [topic, dlqTopic].map((value) => ({
          topic: value,
          numPartitions: 1,
          replicationFactor: 1,
        })),
      );
      await producer.connect();
      await reader.connect();
      await reader.subscribe({ topic: dlqTopic, fromBeginning: true });
      await reader.run({
        eachMessage: async ({ message }) => failures.push(JSON.parse(message.value.toString())),
      });
      await consumer.start();
      await until(() => consumer.state.ready, 'consumer group join');
      await gatewayRedis.connectRedis();
      await userRedis.connectRedis();
      userConfig.requireGateway = true;
      administrator = await userPrisma.user.create({
        data: {
          email: 'search-admin-' + randomUUID() + '@example.com',
          firstName: 'Search',
          lastName: 'Admin',
          isEmailVerified: true,
          role: 'ADMIN',
        },
      });
      ordinary = await userPrisma.user.create({
        data: {
          email: 'search-user-' + randomUUID() + '@example.com',
          firstName: 'Search',
          lastName: 'User',
          isEmailVerified: true,
        },
      });
      for (const user of [administrator, ordinary]) {
        const tokens = await createSession(user.id);
        user.cookies = tokens;
        sessions.push(jwt.decode(tokens.accessToken).sid);
      }

      sourceUrl = await listen(
        createAdminApp({ config: sourceConfig, prisma: sourcePrisma, logger }),
      );
      const userApp = express();
      userApp.use(gatewayContext);
      userApp.get(['/health', '/ready'], (req, res) => res.json({ status: 'ok' }));
      userApp.use('/internal', internalRoutes);
      const userUrl = await listen(userApp);

      const runtime = {
        ready: async () => true,
        queries,
        reindex: async () => {
          await indexStore.ensure();
          return projection.queueAll();
        },
      };

      const searchUrl = await listen(createApp({ config, runtime, logger }));
      gatewayApp = createGateway({
        config: {
          ...gatewayConfig,
          userServiceUrl: userUrl,
          adminServiceUrl: sourceUrl,
          searchServiceUrl: searchUrl,
          inventoryServiceUrl: searchUrl,
          bookingServiceUrl: searchUrl,
          paymentServiceUrl: searchUrl,
          rateLimitMax: 10000,
          authRateLimitMax: 10000,
        },
        redisClient: gatewayRedis.redisClient,
        logger,
        rateLimitPrefix: scope,
      });
      gatewayUrl = await listen(gatewayApp);
    });
    after(async () => {
      userConfig.requireGateway = previousRequired;
      if (servers.length) {
        const gateway = servers.pop();
        await new Promise((resolve) => gateway.close(resolve));
      }

      gatewayApp?.locals.userProxy.close();
      gatewayApp?.locals.adminProxy.close();
      gatewayApp?.locals.searchProxy.close();
      gatewayApp?.locals.inventoryProxy.close();
      gatewayApp?.locals.bookingProxy.close();
      gatewayApp?.locals.paymentProxy.close();
      for (const server of servers.reverse()) await new Promise((resolve) => server.close(resolve));
      await consumer.stop();
      await reader.stop();
      await reader.disconnect();
      await producer.disconnect();
      await admin.deleteGroups([groupId, readerGroup]);
      await admin.deleteTopics({ topics: [topic, dlqTopic] });
      await admin.disconnect();
      const ids = [administrator?.id, ordinary?.id].filter(Boolean);
      if (ids.length) await userPrisma.user.deleteMany({ where: { id: { in: ids } } });
      if (sessions.length) {
        await gatewayRedis.redisClient.del(sessions.map((id) => 'userservice:session:' + id));
      }

      for await (const keys of gatewayRedis.redisClient.scanIterator({
        MATCH: scope + '*',
        COUNT: 100,
      })) {
        if (keys.length) await gatewayRedis.redisClient.del(keys);
      }

      await sourcePrisma.$disconnect();
      await userPrisma.$disconnect();
      if (gatewayRedis.redisClient.isOpen) gatewayRedis.redisClient.destroy();
      if (userRedis.redisClient.isOpen) userRedis.redisClient.destroy();
      await elastic.indices.delete({
        index: Object.values(indexStore.names).join(','),
        ignore_unavailable: true,
      });
      await elastic.close();
      await pool.end();
    });

    it('persists duplicate IDs once and indexes a self-contained overnight schedule', async () => {
      const g = unique();
      const input = event('SCHEDULE', g.schedule, 'published');
      assert.equal((await projection.apply(validateEvent(input))).status, 'accepted');
      assert.equal((await projection.apply(validateEvent(input))).status, 'duplicate');
      assert.equal(
        (
          await pool.query(
            'SELECT count(*)::int AS count FROM processed_events WHERE event_id=$1',
            [input.id],
          )
        ).rows[0].count,
        1,
      );
      await drain();

      const result = await queries.trains({
        from: g.b.code,
        to: g.c.code,
        date: '2030-01-08',
        classCode: 'SL',
      });

      assert.equal(result.data.length, 1);
      assert.equal(result.data[0].journeys[0].originDate, '2030-01-07');
      assert.equal(result.data[0].journeys[0].from.departure, '2030-01-08T01:05:00.000+05:30');
      assert.equal(
        (await queries.trains({ from: g.c.code, to: g.a.code, date: '2030-01-07' })).data.length,
        0,
      );
      assert.equal(
        (
          await queries.trains({
            from: g.a.code,
            to: g.c.code,
            date: '2030-01-07',
            classCode: '3A',
          })
        ).data.length,
        0,
      );
      assert.equal((await queries.stations({ q: g.a.code })).data[0].id, g.a.id);
    });
    it('suggests correct names for typos, prefixes, and multiword input while ranking exact codes first', async () => {
      const g = unique();
      Object.assign(g.a, {
        code: 'HYBFUZZ',
        name: 'Hyderabad Deccan',
        city: 'Hyderabad',
        state: 'Telangana',
      });
      await apply('STATION', g.a, 'created');
      await drain();
      for (const q of [
        'Hyder',
        'Hydrabad',
        'Hyderabd',
        'Yyderabad',
        'Hyderabad Dec',
        'Hyderbad Deccan',
        'Hyderbad Dec',
      ]) {
        assert.ok(
          (await queries.stations({ q })).data.some((row) => row.id === g.a.id),
          q,
        );
      }

      assert.equal((await queries.locations({ q: 'HYBFUZZ' })).data[0].value, 'HYBFUZZ');
      assert.ok(
        (await queries.locations({ q: 'Hydrabad' })).data.some(
          (row) => row.type === 'CITY' && row.value === cityKey('Hyderabad', 'Telangana'),
        ),
      );
      assert.equal((await queries.stations({ q: 'zxqvbnmlkj' })).data.length, 0);
    });
    it('groups all active city stations across case/spacing, separates states, and counts beyond suggestion limits', async () => {
      const city = 'Groupopolis';
      const state = 'Group State';
      for (let n = 0; n < 24; n++) {
        await apply(
          'STATION',
          {
            ...unique().a,
            city: n % 2 ? '  GROUPopolis  ' : city,
            state: n % 2 ? 'Group   State' : state,
          },
          'created',
        );
      }

      await apply('STATION', { ...unique().a, city, state, isActive: false }, 'created');
      await apply('STATION', { ...unique().a, city, state: 'Other State' }, 'created');
      await drain();
      const found = (await queries.locations({ q: 'Grouopolis', limit: 20 })).data;
      const cities = found.filter((row) => row.type === 'CITY');
      assert.equal(cities.length, 2);
      assert.equal(cities.find((row) => row.value === cityKey(city, state)).stationCount, 24);
      assert.equal(
        cities.find((row) => row.value === cityKey(city, 'Other State')).stationCount,
        1,
      );
      assert.ok(found.some((row) => row.type === 'STATION'));
      assert.ok(found.length <= 20);
    });
    it('searches city/station combinations with all boarding options, state boundaries, dates, and stop order', async () => {
      const g = unique();
      Object.assign(g.a, { city: 'Tripolis', state: 'Journey State' });
      Object.assign(g.b, { city: 'Tripolis', state: 'Journey State' });
      Object.assign(g.c, { city: 'Arrivalpolis', state: 'End State' });
      g.schedule.originDepartureTime = '10:00:00';
      await apply('SCHEDULE', g.schedule, 'published');
      const other = unique();
      Object.assign(other.a, { city: 'Tripolis', state: 'Other State' });
      await apply('SCHEDULE', other.schedule, 'published');
      await drain();
      const from = cityKey(g.a.city, g.a.state);
      const to = cityKey(g.c.city, g.c.state);
      const all = await queries.trains({ from, to, date: '2030-01-07' });
      assert.equal(all.data.length, 1);
      assert.equal(all.pagination.total, 1);
      assert.deepEqual(
        all.data[0].journeys.map((row) => row.from.code),
        [g.a.code, g.b.code],
      );
      assert.equal(
        (await queries.trains({ from, to: g.c.code, date: '2030-01-07' })).data[0].journeys.length,
        2,
      );
      assert.equal(
        (await queries.trains({ from: g.b.code, to, date: '2030-01-07' })).data[0].journeys.length,
        1,
      );
      assert.equal(
        (await queries.trains({ from: to, to: from, date: '2030-01-07' })).data.length,
        0,
      );
      assert.equal((await queries.trains({ from, to, date: '2030-01-08' })).data.length, 0);
      const overnight = unique();
      Object.assign(overnight.b, { city: 'Nightopolis', state: 'Night State' });
      await apply('SCHEDULE', overnight.schedule, 'published');
      await drain();

      const late = (
        await queries.trains({
          from: cityKey('Nightopolis', 'Night State'),
          to: overnight.c.code,
          date: '2030-01-08',
        })
      ).data;

      assert.equal(late[0].journeys[0].originDate, '2030-01-07');
      assert.equal(late[0].journeys[0].from.code, overnight.b.code);
    });
    it('refreshes city membership and suggestions when catalogue station metadata or status changes', async () => {
      const g = unique();
      Object.assign(g.a, { city: 'Beforepolis', state: 'Move State' });
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      const old = cityKey('Beforepolis', 'Move State');
      const moved = cityKey('Afterpolis', 'Move State');
      await apply('STATION', { ...g.a, revision: 2, city: 'Afterpolis' }, 'updated');
      await drain();
      assert.equal(
        (await queries.trains({ from: old, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
      assert.equal(
        (await queries.trains({ from: moved, to: g.c.code, date: '2030-01-07' })).data.length,
        1,
      );
      assert.equal(
        (await queries.locations({ q: 'Beforepolis' })).data.some((row) => row.value === old),
        false,
      );
      await apply(
        'STATION',
        { ...g.a, revision: 3, city: 'Afterpolis', isActive: false },
        'deactivated',
      );
      await drain();
      assert.equal(
        (await queries.locations({ q: 'Afterpolis' })).data.some((row) => row.value === moved),
        false,
      );
      assert.equal(
        (await queries.trains({ from: moved, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
    });
    it('paginates large city journey combinations without losing station membership', async () => {
      const g = unique();

      const stops = Array.from({ length: 12 }, () => ({
        ...unique().a,
        city: 'Pagingpolis',
        state: 'Paging State',
      }));

      g.route.stops = stops.map((station, index) => ({
        id: randomUUID(),
        stationId: station.id,
        station,
        stopSequence: index + 1,
        distanceFromOriginMeters: index * 10000,
      }));
      g.schedule.originDepartureTime = '10:00:00';
      g.schedule.timings = g.route.stops.map((stop, index) => ({
        id: randomUUID(),
        routeStopId: stop.id,
        arrivalOffsetMinutes: index ? index * 10 : null,
        departureOffsetMinutes: index === 11 ? null : index * 10,
      }));
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      const key = cityKey('Pagingpolis', 'Paging State');
      const input = { from: key, to: key, date: '2030-01-07' };
      const first = (await queries.trains(input)).data[0];
      const second = (await queries.trains({ ...input, journeyPage: 2 })).data[0];
      assert.equal(first.journeyPagination.total, 66);
      assert.equal(first.journeys.length, 20);
      assert.equal(second.journeys.length, 20);
      assert.equal(new Set([...first.journeys, ...second.journeys].map((row) => row.id)).size, 40);
      assert.equal((await queries.trains({ ...input, journeyPage: 4 })).data[0].journeys.length, 6);
    });
    it('ignores older revisions and retains archive/delete tombstones against replay', async () => {
      const g = unique();
      await apply('SCHEDULE', g.schedule, 'published');
      await apply('SCHEDULE', { ...g.schedule, revision: 3, status: 'ARCHIVED' }, 'archived');
      assert.equal((await apply('SCHEDULE', g.schedule, 'published')).status, 'stale');
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
      await apply('SCHEDULE', { id: g.schedule.id, revision: 4, deleted: true }, 'deleted');
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();

      const row = (
        await pool.query(
          "SELECT source_revision,payload FROM catalog_entities WHERE entity_type='SCHEDULE' AND entity_id=$1",
          [g.schedule.id],
        )
      ).rows[0];

      assert.equal(row.source_revision, 4);
      assert.equal(row.payload.deleted, true);
    });
    it('uses current station/train revisions and rebuilds dependent schedules on metadata changes', async () => {
      const g = unique();
      await apply('STATION', { ...g.a, revision: 5, isActive: false }, 'deactivated');
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
      await apply('STATION', { ...g.a, revision: 6 }, 'updated');
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        1,
      );
      const code = 'N' + randomBytes(3).toString('hex').toUpperCase();
      await apply('STATION', { ...g.a, revision: 7, code, name: 'Renamed station' }, 'updated');
      await apply('TRAIN', { ...g.train, revision: 3, name: 'Renamed express' }, 'updated');
      await drain();
      const found = await queries.trains({ from: code, to: g.c.code, date: '2030-01-07' });
      assert.equal(found.data[0].train.name, 'Renamed express');
      assert.equal(found.data[0].journeys[0].from.name, 'Renamed station');
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
      await apply('TRAIN', { ...g.train, revision: 4, status: 'INACTIVE' }, 'deactivated');
      await drain();
      assert.equal(
        (await queries.trains({ from: code, to: g.c.code, date: '2030-01-07' })).data.length,
        0,
      );
    });
    it('matches station occurrences in order, not a later revisit with an earlier destination', async () => {
      const g = unique();
      g.schedule.originDepartureTime = '00:00:00';
      g.route.stops = [g.a, g.b, g.a, g.c].map((station, index) => ({
        id: randomUUID(),
        stationId: station.id,
        station,
        stopSequence: index + 1,
        distanceFromOriginMeters: index * 100000,
      }));
      g.schedule.timings = g.route.stops.map((stop, index) => ({
        id: randomUUID(),
        routeStopId: stop.id,
        arrivalOffsetMinutes: [null, 50, 1500, 1560][index],
        departureOffsetMinutes: [0, 55, 1505, null][index],
      }));
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.b.code, date: '2030-01-08' })).data.length,
        0,
      );
      const result = await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-08' });
      assert.equal(result.data[0].journeys[0].from.stopSequence, 3);
      assert.equal(result.data[0].journeys[0].originDate, '2030-01-07');
    });
    it('keeps Elasticsearch and Node timezone calculations consistent over daylight saving', async () => {
      const g = fixture({
        suffix: randomBytes(2).toString('hex').toUpperCase(),
        timezone: 'America/New_York',
      });

      g.schedule.runningDays = ['SATURDAY'];
      g.schedule.validFrom = '2026-03-01';
      g.schedule.validUntil = '2026-03-31';
      g.schedule.timings[1].arrivalOffsetMinutes = 150;
      g.schedule.timings[1].departureOffsetMinutes = 155;
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      const found = await queries.trains({ from: g.b.code, to: g.c.code, date: '2026-03-08' });
      assert.equal(found.data[0].journeys[0].from.departure, '2026-03-08T03:05:00.000-04:00');
      assert.equal(found.data[0].journeys[0].originDate, '2026-03-07');
    });
    it('retains durable indexing jobs while Elasticsearch transport fails and recovers later', async () => {
      const g = unique();
      const input = event('SCHEDULE', g.schedule, 'published');
      await projection.apply(validateEvent(input));

      const failing = createIndexer({
        pool,
        logger,
        indexStore: {
          write: async () => {
            throw new Error('ES unavailable');
          },
          refresh: async () => {},
        },
      });

      await failing.run({ limit: 1 });
      assert.ok(await processed(input.id));
      assert.ok((await pool.query('SELECT 1 FROM index_jobs WHERE attempts>0')).rowCount);
      await pool.query('UPDATE index_jobs SET next_attempt_at=NOW()');
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        1,
      );
    });
    it('consumes Kafka into durable projection jobs before committing offsets, including duplicate delivery', async () => {
      const g = unique();
      const input = event('SCHEDULE', g.schedule, 'published');
      await send(input);
      await send(input);
      await until(() => processed(input.id), 'Kafka projection commit');
      await until(async () => {
        const offsets = await admin.fetchTopicOffsets(topic);
        const [{ partitions }] = await admin.fetchOffsets({ groupId, topics: [topic] });
        return partitions[0].offset === offsets[0].offset;
      }, 'Kafka offset commit');
      assert.ok(await projection.pending());
      assert.equal(
        (
          await pool.query(
            'SELECT count(*)::int AS count FROM processed_events WHERE event_id=$1',
            [input.id],
          )
        ).rows[0].count,
        1,
      );
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        1,
      );
    });
    it('dead-letters malformed catalogue events with safe metadata and continues its partition', async () => {
      await producer.send({ topic, acks: -1, messages: [{ value: '{broken JSON' }] });
      const g = unique();
      const input = event('STATION', g.a, 'created');
      await send(input);
      await until(
        () => failures.length > 0 && processed(input.id),
        'dead letter and following valid event',
      );
      assert.equal(failures[0].reason, 'INVALID_CATALOG_JSON');
      assert.equal(failures[0].source.topic, topic);
      assert.equal(Object.hasOwn(failures[0], 'data'), false);
    });
    it('retries a database outage without dead-lettering or committing the blocked event', async () => {
      const input = event('STATION', unique().a, 'created');
      databaseOffline = true;
      try {
        await send(input);
        await until(() => failedClaims > 0, 'database outage observed');
        assert.equal(await processed(input.id), false);
      } finally {
        databaseOffline = false;
      }

      await until(() => processed(input.id), 'database recovery');
      assert.equal(
        failures.some((value) => value.eventId === input.id),
        false,
      );
      await drain();
    });

    it('bootstraps from private admin snapshots without any retained Kafka messages', async () => {
      const service = createCatalogService(sourcePrisma);
      const actor = { userId: administrator.id, requestId: randomUUID() };
      const suffix = randomBytes(3).toString('hex').toUpperCase();
      const stations = [];
      for (const prefix of ['A', 'B']) {
        stations.push(
          (
            await service.create(
              'stations',
              { code: prefix + suffix, name: 'Bootstrap ' + prefix, city: 'City', state: 'State' },
              actor,
            )
          ).data,
        );
      }

      const train = (
        await service.create(
          'trains',
          {
            trainNumber: String(Math.floor(10000 + Math.random() * 89999)),
            name: 'Bootstrap Express',
            trainType: 'EXPRESS',
          },
          actor,
        )
      ).data;

      let route = (
        await service.create(
          'routes',
          {
            routeCode: 'R' + suffix,
            name: 'Bootstrap route',
            version: 1,
            stops: stations.map((station, index) => ({
              stationId: station.id,
              stopSequence: index + 1,
              distanceFromOriginMeters: index * 100000,
            })),
          },
          actor,
        )
      ).data;
      let layout = (
        await service.create(
          'coach-types',
          {
            code: 'SL' + suffix,
            name: 'Sleeper',
            layoutVersion: 1,
            classCode: 'SL',
            seats: [{ seatNumber: '1', seatType: 'LOWER' }],
          },
          actor,
        )
      ).data;
      route = (
        await service.mutate(
          'routes',
          route.id,
          { expectedRevision: route.revision },
          actor,
          'publish',
        )
      ).data;
      layout = (
        await service.mutate(
          'coach-types',
          layout.id,
          { expectedRevision: layout.revision },
          actor,
          'publish',
        )
      ).data;
      let composition = (
        await service.create(
          'compositions',
          {
            trainId: train.id,
            version: 1,
            coaches: [{ coachTypeId: layout.id, coachCode: 'S1', position: 1 }],
          },
          actor,
        )
      ).data;
      composition = (
        await service.mutate(
          'compositions',
          composition.id,
          { expectedRevision: 1 },
          actor,
          'publish',
        )
      ).data;
      let schedule = (
        await service.create(
          'schedules',
          {
            trainId: train.id,
            routeId: route.id,
            compositionId: composition.id,
            version: 1,
            runningDays: ['MONDAY'],
            originDepartureTime: '10:00',
            validFrom: '2030-01-01',
            validUntil: null,
            timings: route.stops.map((stop, index) => ({
              routeStopId: stop.id,
              arrivalOffsetMinutes: index ? 90 : null,
              departureOffsetMinutes: index ? null : 0,
            })),
          },
          actor,
        )
      ).data;
      schedule = (
        await service.mutate('schedules', schedule.id, { expectedRevision: 1 }, actor, 'publish')
      ).data;
      const denied = await fetch(sourceUrl + '/internal/catalog/snapshot?resource=stations');
      assert.equal(denied.status, 403);
      await denied.text();
      const url = sourceUrl + '/internal/catalog/snapshot?resource=stations&limit=1';
      const headers = { 'X-Catalog-Sync-Key': config.catalogSyncSecret };
      const first = await (await fetch(url, { headers })).json();
      const again = await (await fetch(url, { headers })).json();
      assert.equal(first.events[0].id, again.events[0].id);
      assert.ok(first.nextCursor);

      const sync = createCatalogSync({
        pool,
        projection,
        logger,
        config: { ...config, adminServiceUrl: sourceUrl },
      });

      await sync.sync();
      assert.equal(await projection.initialized(), true);
      await drain();

      const found = await queries.trains({
        from: stations[0].code,
        to: stations[1].code,
        date: '2030-01-07',
      });

      assert.equal(found.data[0].scheduleId, schedule.id);

      const live = await sourcePrisma.adminOutboxEvent.findFirstOrThrow({
        where: { entityId: schedule.id, eventType: 'train.schedule.published' },
      });

      assert.equal((await projection.apply(validateEvent(live.payload))).status, 'stale');
    });
    it('serves public gateway searches, validates parameters, and protects index rebuilds with current admin roles', async () => {
      const g = unique();
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      let response = await fetch(
        gatewayUrl +
          '/api/v1/search/trains?from=' +
          g.a.code +
          '&to=' +
          g.c.code +
          '&date=2030-01-07',
      );
      assert.equal(response.status, 200);
      const found = await response.json();
      assert.equal(found.data[0].train.id, g.train.id);
      response = await fetch(gatewayUrl + '/api/v1/search/trains/' + g.train.trainNumber);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.id, g.train.id);
      response = await fetch(gatewayUrl + '/api/v1/search/locations?q=Hydrabad');
      assert.equal(response.status, 200);
      const locations = await response.json();
      assert.ok(locations.data.some((row) => row.type === 'CITY'));
      response = await fetch(
        gatewayUrl +
          '/api/v1/search/trains?' +
          new URLSearchParams({
            from: cityKey(g.a.city, g.a.state),
            to: g.c.code,
            date: '2030-01-07',
          }),
      );
      assert.equal(response.status, 200);
      assert.ok((await response.json()).data.some((row) => row.train.id === g.train.id));
      for (const value of ['city:garbage', 'city:W10', 'Hyderabad City']) {
        response = await fetch(
          gatewayUrl +
            '/api/v1/search/trains?' +
            new URLSearchParams({ from: value, to: g.c.code, date: '2030-01-07' }),
        );
        assert.equal(response.status, 400);
        await response.text();
      }

      response = await fetch(
        gatewayUrl +
          '/api/v1/search/trains?from=' +
          g.a.code +
          '&to=' +
          g.c.code +
          '&date=2030-02-30',
      );
      assert.equal(response.status, 400);
      await response.text();
      response = await fetch(
        gatewayUrl +
          '/api/v1/search/trains?from=' +
          g.a.code +
          '&to=' +
          g.c.code +
          '&date=2030-01-07&query=arbitrary',
      );
      assert.equal(response.status, 400);
      await response.text();

      const request = async (cookies) => {
        const result = await fetch(gatewayUrl + '/api/v1/search/reindex', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: Object.entries(cookies || {})
              .map(([key, value]) => key + '=' + value)
              .join('; '),
            'X-User-Role': 'ADMIN',
          },
          body: '{}',
        });

        await result.text();
        return result.status;
      };

      assert.equal(await request(), 401);
      assert.equal(await request(ordinary.cookies), 403);
      assert.equal(await request(administrator.cookies), 202);
      await drain();
      const direct = await fetch(gatewayUrl + '/internal/catalog/snapshot?resource=stations');
      assert.equal(direct.status, 404);
      await direct.text();
    });
    it('upgrades existing mappings and rebuilds city fields without deleting catalogue or event history', async () => {
      const g = unique();
      Object.assign(g.a, { city: 'Upgradepolis', state: 'Upgrade State' });
      await apply('SCHEDULE', g.schedule, 'published');
      await drain();
      const name = indexStore.names.STATION;
      const current = (await elastic.indices.getMapping({ index: name }))[name].mappings;
      const legacy = (await elastic.get({ index: name, id: g.a.id }))._source;
      delete legacy.cityKey;
      delete current.properties.cityKey;
      current._meta = { schemaVersion: 1 };
      await elastic.indices.delete({ index: name });
      await elastic.indices.create({
        index: name,
        mappings: current,
        settings: { number_of_shards: 1, number_of_replicas: 0 },
      });
      await elastic.index({ index: name, id: g.a.id, document: legacy });
      assert.equal(await indexStore.ensure(), true);
      await projection.queueAll();
      await indexStore.markSchemaReady();
      await drain();
      assert.equal(await indexStore.ensure(), false);
      assert.ok(
        (await queries.locations({ q: 'Upgradepolis' })).data.some(
          (row) => row.value === cityKey('Upgradepolis', 'Upgrade State'),
        ),
      );
      assert.equal(
        (
          await queries.trains({
            from: cityKey('Upgradepolis', 'Upgrade State'),
            to: g.c.code,
            date: '2030-01-07',
          })
        ).data[0].train.id,
        g.train.id,
      );
    });
    it('rebuilds lost Elasticsearch indices from PostgreSQL even when duplicate Kafka events are skipped', async () => {
      const g = unique();
      const input = event('SCHEDULE', g.schedule, 'published');
      await projection.apply(validateEvent(input));
      await drain();
      await elastic.indices.delete({ index: Object.values(indexStore.names).join(',') });
      assert.equal(await indexStore.ensure(), true);
      assert.equal((await projection.apply(validateEvent(input))).status, 'duplicate');
      await projection.queueAll();
      await drain();
      assert.equal(
        (await queries.trains({ from: g.a.code, to: g.c.code, date: '2030-01-07' })).data.length,
        1,
      );
    });
  },
);
