const assert = require('node:assert/strict');
const { randomUUID, randomBytes, randomInt } = require('node:crypto');
const { createRequire } = require('node:module');
const { before, after, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.GATEWAY_SHARED_SECRET = randomBytes(48).toString('hex');
const config = require('../config');
if (!/^\/irctc_admin_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname)) {
  throw new Error('Admin API tests require an isolated irctc_admin_test_<hex> database');
}

const prisma = require('../config/prisma');
const { pool } = require('../config/database');
const { kafka } = require('../config/kafka');
const { createApp } = require('../app');
const { createCatalogPublisher } = require('../events/catalogPublisher');
const { createApp: createGateway } = require('../../apigateway/app');
const gatewayConfig = require('../../apigateway/config');
const gatewayRedis = require('../../apigateway/config/redis');
const userRequire = createRequire(require.resolve('../../userservice/package.json'));
const express = userRequire('express');
const cookieParser = userRequire('cookie-parser');
const argon2 = userRequire('argon2');
const jwt = userRequire('jsonwebtoken');
const userPrisma = require('../../userservice/config/prisma');
const userRedis = require('../../userservice/config/redis');
const userConfig = require('../../userservice/config');
const userLogger = require('../../userservice/config/logger');
const { login, refresh, logout, me } = require('../../userservice/controllers/auth.controller');
const gatewayContext = require('../../userservice/middleware/gatewayContext');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');
const internalRoutes = require('../../userservice/routes/internal.route');
const errorHandler = require('../../userservice/middleware/errorHandler');
const { createTopics } = require('../../shared/test/createTopics');
const logger = { info() {}, warn() {}, error() {} };

describe(
  'admin APIs through real gateway authentication, role checks, and Kafka',
  { timeout: 120000 },
  () => {
    const scope = 'admin-api-test:' + randomUUID() + ':';
    const topic = 'irctc-catalog-test-' + randomUUID();
    const groupId = 'irctc-catalog-reader-' + randomUUID();
    const kafkaAdmin = kafka.admin();

    const producer = kafka.producer({
      allowAutoTopicCreation: false,
      idempotent: true,
      maxInFlightRequests: 1,
    });

    const reader = kafka.consumer({ groupId, allowAutoTopicCreation: false });
    const received = [];
    const sessionIds = new Set();
    let administrator;
    let ordinary;
    let adminCookies;
    let userCookies;
    let servers = [];
    let gateway;
    let baseUrl;
    let adminUrl;
    let graph;
    const password = 'A long admin integration password!';
    const originalRequired = userConfig.requireGateway;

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
      const end = Date.now() + 25000;
      while (Date.now() < end) {
        if (await predicate()) return;
        await delay(25);
      }

      throw new Error('Timed out: ' + label);
    }

    async function request(
      path,
      { method = 'GET', body, cookies = adminCookies, headers = {} } = {},
    ) {
      const response = await fetch(baseUrl + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: Object.entries(cookies || {})
            .map(([key, value]) => key + '=' + value)
            .join('; '),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });

      const newCookies = {};
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';')[0];
        const split = pair.indexOf('=');
        const value = decodeURIComponent(pair.slice(split + 1));
        newCookies[pair.slice(0, split)] = value;
        const claims = jwt.decode(value);
        if (claims?.sid) sessionIds.add(claims.sid);
      }

      return { status: response.status, body: await response.json(), cookies: newCookies };
    }

    async function auth(user) {
      const result = await request('/api/v1/auth/login', {
        method: 'POST',
        body: { email: user.email, password },
        cookies: {},
      });

      assert.equal(result.status, 200);
      return result.cookies;
    }

    async function create(resource, body) {
      const result = await request('/api/v1/admin/' + resource, { method: 'POST', body });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body;
    }

    async function change(resource, id, body, verb = 'PATCH') {
      const result = await request('/api/v1/admin/' + resource + '/' + id, { method: verb, body });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body;
    }

    async function publish(resource, row) {
      const result = await request('/api/v1/admin/' + resource + '/' + row.id + '/publish', {
        method: 'POST',
        body: { expectedRevision: row.revision },
      });

      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.data;
    }

    before(async () => {
      userLogger.silent = true;
      userConfig.requireGateway = true;
      await gatewayRedis.connectRedis();
      await userRedis.connectRedis();
      const hash = await argon2.hash(password, { type: argon2.argon2id });
      administrator = await userPrisma.user.create({
        data: {
          email: 'admin-api-' + randomUUID() + '@example.com',
          firstName: 'Admin',
          lastName: 'Test',
          passwordHash: hash,
          isEmailVerified: true,
          role: 'ADMIN',
        },
      });
      ordinary = await userPrisma.user.create({
        data: {
          email: 'user-api-' + randomUUID() + '@example.com',
          firstName: 'User',
          lastName: 'Test',
          passwordHash: hash,
          isEmailVerified: true,
        },
      });
      const userApp = express();
      userApp.use(gatewayContext);
      userApp.use(express.json());
      userApp.use(cookieParser());
      userApp.get('/health', (req, res) => res.json({ status: 'ok' }));
      userApp.use('/internal', internalRoutes);
      userApp.post('/api/v1/auth/login', login);
      userApp.post('/api/v1/auth/refresh', refresh);
      userApp.post('/api/v1/auth/logout', logout);
      userApp.get('/api/v1/auth/me', requireGatewayUser, me);
      userApp.use(errorHandler);
      const userUrl = await listen(userApp);
      adminUrl = await listen(createApp({ config, prisma, logger }));
      gateway = createGateway({
        config: {
          ...gatewayConfig,
          userServiceUrl: userUrl,
          adminServiceUrl: adminUrl,
          searchServiceUrl: adminUrl,
          inventoryServiceUrl: adminUrl,
          bookingServiceUrl: adminUrl,
          paymentServiceUrl: adminUrl,
          rateLimitMax: 10000,
          authRateLimitMax: 10000,
        },
        redisClient: gatewayRedis.redisClient,
        logger,
        rateLimitPrefix: scope,
      });
      baseUrl = await listen(gateway);
      adminCookies = await auth(administrator);
      userCookies = await auth(ordinary);
      await kafkaAdmin.connect();
      await createTopics(kafkaAdmin, [{ topic, numPartitions: 1, replicationFactor: 1 }]);
      await producer.connect();
      await reader.connect();
      await reader.subscribe({ topic, fromBeginning: true });
      await reader.run({
        eachMessage: async ({ message }) => received.push(JSON.parse(message.value.toString())),
      });
    });
    after(async () => {
      userConfig.requireGateway = originalRequired;
      if (servers.length) {
        const server = servers.pop();
        await new Promise((resolve) => server.close(resolve));
      }

      gateway?.locals.userProxy.close();
      gateway?.locals.adminProxy.close();
      gateway?.locals.searchProxy.close();
      gateway?.locals.inventoryProxy.close();
      gateway?.locals.bookingProxy.close();
      gateway?.locals.paymentProxy.close();
      for (const server of servers.reverse()) await new Promise((resolve) => server.close(resolve));
      await reader.stop();
      await reader.disconnect();
      await producer.disconnect();
      await kafkaAdmin.deleteGroups([groupId]);
      await kafkaAdmin.deleteTopics({ topics: [topic] });
      await kafkaAdmin.disconnect();
      const ids = [administrator?.id, ordinary?.id].filter(Boolean);
      if (ids.length) await userPrisma.user.deleteMany({ where: { id: { in: ids } } });
      if (sessionIds.size) {
        await gatewayRedis.redisClient.del(
          [...sessionIds].map((id) => 'userservice:session:' + id),
        );
      }

      for (const id of ids) await gatewayRedis.redisClient.del('userservice:profile:' + id);
      for await (const keys of gatewayRedis.redisClient.scanIterator({
        MATCH: scope + '*',
        COUNT: 100,
      })) {
        if (keys.length) await gatewayRedis.redisClient.del(keys);
      }

      await pool.end();
      await prisma.$disconnect();
      await userPrisma.$disconnect();
      if (userRedis.redisClient.isOpen) userRedis.redisClient.destroy();
      if (gatewayRedis.redisClient.isOpen) gatewayRedis.redisClient.destroy();
    });

    it('rejects missing sessions, normal users, forged headers, and direct service bypass', async () => {
      assert.equal((await request('/api/v1/admin/trains', { cookies: {} })).status, 401);
      assert.equal(
        (
          await request('/api/v1/admin/trains', {
            cookies: userCookies,
            headers: {
              'X-User-Role': 'ADMIN',
              'X-User-ID': administrator.id,
              'X-Gateway-Key': config.gatewaySharedSecret,
            },
          })
        ).status,
        403,
      );
      const claims = { ...jwt.decode(userCookies.accessToken), role: 'ADMIN' };
      const staleRole = jwt.sign(claims, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256' });
      assert.equal(
        (await request('/api/v1/admin/trains', { cookies: { accessToken: staleRole } })).status,
        403,
      );
      const direct = await fetch(adminUrl + '/api/v1/admin/trains');
      assert.equal(direct.status, 403);
      await direct.text();

      const internal = await fetch(adminUrl + '/api/v1/admin/trains', {
        headers: {
          'X-Gateway-Key': config.gatewaySharedSecret,
          'X-User-ID': ordinary.id,
          'X-Session-ID': randomUUID(),
          'X-User-Role': 'USER',
        },
      });

      assert.equal(internal.status, 403);
      await internal.text();
      assert.equal((await request('/internal/auth/authorization')).status, 404);
    });

    it('checks the current database role on every admin request, including revocation', async () => {
      assert.equal((await request('/api/v1/admin/trains')).status, 200);
      await userPrisma.user.update({ where: { id: administrator.id }, data: { role: 'USER' } });
      assert.equal((await request('/api/v1/admin/trains')).status, 403);
      await userPrisma.user.update({ where: { id: administrator.id }, data: { role: 'ADMIN' } });
      assert.equal((await request('/api/v1/admin/trains')).status, 200);
      const extra = await auth(administrator);
      const claims = jwt.decode(extra.accessToken);
      await gatewayRedis.redisClient.del('userservice:session:' + claims.sid);
      assert.equal((await request('/api/v1/admin/trains', { cookies: extra })).status, 401);
    });

    it('creates and publishes a complete train, route, layout, composition, and overnight schedule', async () => {
      const suffix = randomBytes(4).toString('hex').toUpperCase();
      const stations = [];
      for (const letter of ['A', 'B', 'C']) {
        stations.push(
          (
            await create('stations', {
              code: letter + suffix,
              name: 'Station ' + letter,
              city: 'Test City',
              state: 'Test State',
            })
          ).data,
        );
      }

      const train = (
        await create('trains', {
          trainNumber: String(randomInt(1, 10000000000)),
          name: 'Admin demo train',
          trainType: 'EXPRESS',
        })
      ).data;

      let route = (
        await create('routes', {
          routeCode: 'R' + suffix,
          name: 'Demo route',
          version: 1,
          stops: stations.map((station, index) => ({
            stationId: station.id,
            stopSequence: index + 1,
            distanceFromOriginMeters: index * 100000,
          })),
        })
      ).data;
      let layout = (
        await create('coach-types', {
          code: 'SL' + suffix,
          name: 'Sleeper layout',
          layoutVersion: 1,
          classCode: 'SL',
          seats: [
            { seatNumber: '1', seatType: 'LOWER' },
            { seatNumber: '2', seatType: 'UPPER' },
          ],
        })
      ).data;
      assert.equal(layout.classCode, 'SL');
      route = await publish('routes', route);
      layout = await publish('coach-types', layout);
      let composition = (
        await create('compositions', {
          trainId: train.id,
          version: 1,
          coaches: [
            { coachTypeId: layout.id, coachCode: 'S1', position: 1 },
            { coachTypeId: layout.id, coachCode: 'S2', position: 2 },
          ],
        })
      ).data;
      composition = await publish('compositions', composition);
      let schedule = (
        await create('schedules', {
          trainId: train.id,
          routeId: route.id,
          compositionId: composition.id,
          version: 1,
          runningDays: ['MONDAY', 'WEDNESDAY'],
          originDepartureTime: '23:30',
          validFrom: '2032-01-01',
          validUntil: '2032-12-31',
          timings: route.stops.map((stop, index) => ({
            routeStopId: stop.id,
            arrivalOffsetMinutes: [null, 90, 240][index],
            departureOffsetMinutes: [0, 95, null][index],
          })),
        })
      ).data;

      const changed = await change('schedules', schedule.id, {
        expectedRevision: schedule.revision,
        timings: schedule.timings.map((time, index) => ({
          routeStopId: time.routeStopId,
          arrivalOffsetMinutes: [null, 100, 240][index],
          departureOffsetMinutes: [0, 105, null][index],
        })),
      });

      schedule = changed.data;
      assert.equal(schedule.revision, 2);
      schedule = await publish('schedules', schedule);
      assert.equal(schedule.revision, 3);
      assert.equal(schedule.originDepartureTime, '23:30:00');
      assert.equal(schedule.validFrom, '2032-01-01');
      assert.equal(schedule.composition.coachTypes.length, 1);
      assert.equal(schedule.composition.coaches.length, 2);
      assert.equal(schedule.composition.coachTypes[0].seats.length, 2);
      const read = await request('/api/v1/admin/schedules/' + schedule.id);
      assert.equal(read.status, 200);
      assert.equal(read.body.data.route.stops.length, 3);

      const listed = await request(
        '/api/v1/admin/schedules?trainId=' + train.id + '&status=PUBLISHED',
      );

      assert.equal(listed.body.pagination.total, 1);

      const audits = await prisma.adminAuditLog.findMany({
        where: { entityId: schedule.id },
        orderBy: { createdAt: 'asc' },
      });

      assert.equal(audits.length, 3);
      assert.ok(audits.every((row) => row.actorUserId === administrator.id));
      graph = { stations, train, route, layout, composition, schedule };
    });

    it('rejects invalid writes, stale revisions, immutable changes, and mismatched references atomically', async () => {
      assert.equal(
        (
          await request('/api/v1/admin/stations', {
            method: 'POST',
            body: {
              code: 'BAD',
              name: 'Bad',
              city: 'City',
              state: 'State',
              actorUserId: ordinary.id,
            },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request('/api/v1/admin/stations', {
            method: 'POST',
            body: { code: graph.stations[0].code, name: 'Duplicate', city: 'City', state: 'State' },
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await request('/api/v1/admin/routes/' + graph.route.id, {
            method: 'PATCH',
            body: { expectedRevision: graph.route.revision, name: 'Changed' },
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await request('/api/v1/admin/trains/' + graph.train.id, {
            method: 'PATCH',
            body: { expectedRevision: 99, name: 'Stale' },
          })
        ).status,
        409,
      );

      const badTrain = (
        await create('trains', {
          trainNumber: String(randomInt(1, 10000000000)),
          name: 'Different train',
          trainType: 'EXPRESS',
        })
      ).data;

      const before = await prisma.adminOutboxEvent.count();
      assert.equal(
        (
          await request('/api/v1/admin/schedules', {
            method: 'POST',
            body: {
              trainId: badTrain.id,
              routeId: graph.route.id,
              compositionId: graph.composition.id,
              version: 1,
              runningDays: ['MONDAY'],
              originDepartureTime: '12:00',
              validFrom: '2032-01-01',
            },
          })
        ).status,
        409,
      );
      assert.equal(await prisma.adminOutboxEvent.count(), before);

      const empty = (
        await create('routes', {
          routeCode: 'EMPTY' + randomBytes(4).toString('hex'),
          name: 'Incomplete',
          version: 1,
        })
      ).data;
      const failed = await request('/api/v1/admin/routes/' + empty.id + '/publish', {
        method: 'POST',
        body: { expectedRevision: empty.revision },
      });

      assert.equal(failed.status, 422, JSON.stringify(failed.body));
      assert.equal(
        (await prisma.route.findUniqueOrThrow({ where: { id: empty.id } })).status,
        'DRAFT',
      );
    });

    it('serializes concurrent edits and records only one winning revision', async () => {
      const station = (
        await create('stations', {
          code: 'X' + randomBytes(4).toString('hex').toUpperCase(),
          name: 'Concurrent',
          city: 'City',
          state: 'State',
        })
      ).data;
      const results = await Promise.all(
        ['First', 'Second'].map((name) =>
          request('/api/v1/admin/stations/' + station.id, {
            method: 'PATCH',
            body: { expectedRevision: station.revision, name },
          }),
        ),
      );

      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
      assert.equal(await prisma.adminOutboxEvent.count({ where: { entityId: station.id } }), 2);
    });

    it('publishes versioned API snapshots through real Kafka with stable IDs and aggregate keys', async () => {
      const pending = await prisma.adminOutboxEvent.count({ where: { publishedAt: null } });

      const publisher = createCatalogPublisher({
        pool,
        logger,
        send: async (event, key) =>
          producer.send({ topic, acks: -1, messages: [{ key, value: JSON.stringify(event) }] }),
      });

      await publisher.publishPending({ limit: 200 });
      await until(() => received.length >= pending, 'catalogue Kafka delivery');
      assert.equal(await prisma.adminOutboxEvent.count({ where: { publishedAt: null } }), 0);
      const schedule = received.find((event) => event.type === 'train.schedule.published');
      assert.equal(schedule.version, 1);
      assert.equal(schedule.aggregate.id, graph.schedule.id);
      assert.equal(schedule.aggregate.version, 3);
      assert.equal(schedule.data.composition.coachTypes[0].seats.length, 2);
      const revisions = new Map();
      for (const event of received) {
        const key = event.aggregate.type + ':' + event.aggregate.id;
        const previous = revisions.get(key) || 0;
        assert.ok(event.aggregate.version > previous);
        revisions.set(key, event.aggregate.version);
      }
    });

    it('keeps broker failures pending, blocks later entity revisions, and retries without losing audit data', async () => {
      const created = await create('stations', {
        code: 'Y' + randomBytes(4).toString('hex').toUpperCase(),
        name: 'Retry',
        city: 'City',
        state: 'State',
      });

      await change('stations', created.data.id, { expectedRevision: 1, name: 'Retry updated' });

      const offline = createCatalogPublisher({
        pool,
        logger,
        send: async () => {
          throw new Error('Broker offline');
        },
      });

      await offline.publishPending({ limit: 1 });

      const first = await prisma.adminOutboxEvent.findUniqueOrThrow({
        where: { eventId: created.meta.eventId },
      });

      assert.equal(first.publishedAt, null);
      assert.equal(first.attempts, 1);
      const sent = [];

      const recovered = createCatalogPublisher({
        pool,
        logger,
        send: async (event) => sent.push(event),
      });

      assert.equal(await recovered.publishPending(), 0);
      await prisma.adminOutboxEvent.update({
        where: { eventId: first.eventId },
        data: { nextAttemptAt: new Date(0) },
      });
      await Promise.all([recovered.publishPending(), recovered.publishPending()]);
      assert.deepEqual(
        sent.map((event) => event.aggregate.version),
        [1, 2],
      );
      assert.equal(new Set(sent.map((event) => event.id)).size, 2);
      assert.equal(await prisma.adminAuditLog.count({ where: { entityId: created.data.id } }), 2);
    });

    it('republishes the same event ID when the broker accepted it but its acknowledgement was lost', async () => {
      const created = await create('stations', {
        code: 'Z' + randomBytes(4).toString('hex').toUpperCase(),
        name: 'Replay',
        city: 'City',
        state: 'State',
      });
      const ambiguous = createCatalogPublisher({
        pool,
        logger,
        send: async (event, key) => {
          await producer.send({
            topic,
            acks: -1,
            messages: [{ key, value: JSON.stringify(event) }],
          });
          throw new Error('Acknowledgement lost');
        },
      });

      await ambiguous.publishPending({ limit: 1 });
      await prisma.adminOutboxEvent.update({
        where: { eventId: created.meta.eventId },
        data: { nextAttemptAt: new Date(0) },
      });

      const recovered = createCatalogPublisher({
        pool,
        logger,
        send: async (event, key) =>
          producer.send({ topic, acks: -1, messages: [{ key, value: JSON.stringify(event) }] }),
      });

      await recovered.publishPending();
      await until(
        () => received.filter((event) => event.id === created.meta.eventId).length === 2,
        'at-least-once replay',
      );
      assert.ok(
        (
          await prisma.adminOutboxEvent.findUniqueOrThrow({
            where: { eventId: created.meta.eventId },
          })
        ).publishedAt,
      );
    });

    it('deactivates stations/trains and deletes only unused drafts with audited tombstones', async () => {
      const station = (
        await create('stations', {
          code: 'D' + randomBytes(4).toString('hex').toUpperCase(),
          name: 'Deactivate',
          city: 'City',
          state: 'State',
        })
      ).data;
      const inactive = await change(
        'stations',
        station.id,
        { expectedRevision: station.revision },
        'DELETE',
      );

      assert.equal(inactive.data.isActive, false);

      const train = (
        await create('trains', {
          trainNumber: String(randomInt(1, 10000000000)),
          name: 'Deactivate train',
          trainType: 'OTHER',
        })
      ).data;

      assert.equal(
        (await change('trains', train.id, { expectedRevision: train.revision }, 'DELETE')).data
          .status,
        'INACTIVE',
      );

      const draft = (
        await create('routes', {
          routeCode: 'DELETE' + randomBytes(4).toString('hex'),
          name: 'Delete draft',
          version: 1,
        })
      ).data;

      const deleted = await change('routes', draft.id, { expectedRevision: 1 }, 'DELETE');
      assert.equal(deleted.data.deleted, true);
      assert.equal((await request('/api/v1/admin/routes/' + draft.id)).status, 404);
      assert.equal(
        (
          await request('/api/v1/admin/routes/' + graph.route.id, {
            method: 'DELETE',
            body: { expectedRevision: graph.route.revision },
          })
        ).status,
        409,
      );
    });
  },
);
