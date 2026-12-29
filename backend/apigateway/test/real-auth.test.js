const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { before, after, describe, it } = require('node:test');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.GATEWAY_SHARED_SECRET = randomBytes(48).toString('hex');

const config = require('../config');
const logger = require('../config/logger');
const { createApp } = require('../app');
const gatewayRedis = require('../config/redis');
const userRequire = createRequire(require.resolve('../../userservice/package.json'));
const argon2 = userRequire('argon2');
const userConfig = require('../../userservice/config');
const userLogger = require('../../userservice/config/logger');
const prisma = require('../../userservice/config/prisma');
const userRedis = require('../../userservice/config/redis');
const { login, refresh, logout, me } = require('../../userservice/controllers/auth.controller');
const gatewayContext = require('../../userservice/middleware/gatewayContext');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');
const errorHandler = require('../../userservice/middleware/errorHandler');

describe(
  'gateway with real userservice authentication and profile cache',
  { timeout: 60000 },
  () => {
    const scope = `apigateway:integration-test:${randomUUID()}:`;
    const sessionIds = new Set();
    const password = 'A long gateway integration password!';
    let account;
    let upstream;
    let gateway;
    let app;
    let gatewayUrl;
    let upstreamUrl;
    let originalRequired;
    before(async () => {
      logger.silent = true;
      userLogger.silent = true;
      await gatewayRedis.connectRedis();
      await userRedis.connectRedis();
      account = await prisma.user.create({
        data: {
          firstName: 'Gateway',
          lastName: 'Integration',
          email: `gateway-test-${randomUUID()}@example.com`,
          passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
          isEmailVerified: true,
        },
      });
      originalRequired = userConfig.requireGateway;
      userConfig.requireGateway = true;
      const userApp = express();
      userApp.set('trust proxy', 'loopback');
      userApp.use(gatewayContext);
      userApp.use(express.json());
      userApp.use(cookieParser());
      userApp.get(['/health', '/ready'], (req, res) => res.json({ status: 'ok' }));
      userApp.post('/api/v1/auth/login', login);
      userApp.post('/api/v1/auth/refresh', refresh);
      userApp.post('/api/v1/auth/logout', logout);
      userApp.get('/api/v1/auth/me', requireGatewayUser, me);
      userApp.use(errorHandler);
      upstream = userApp.listen(0);
      await new Promise((resolve) => upstream.once('listening', resolve));
      upstreamUrl = `http://localhost:${upstream.address().port}`;
      app = createApp({
        config: {
          ...config,
          userServiceUrl: upstreamUrl,
          adminServiceUrl: upstreamUrl,
          searchServiceUrl: upstreamUrl,
          inventoryServiceUrl: upstreamUrl,
          bookingServiceUrl: upstreamUrl,
          paymentServiceUrl: upstreamUrl,
          authRateLimitMax: 1000,
          rateLimitMax: 1000,
        },
        redisClient: gatewayRedis.redisClient,
        logger,
        rateLimitPrefix: scope,
      });
      gateway = app.listen(0);
      await new Promise((resolve) => gateway.once('listening', resolve));
      gatewayUrl = `http://localhost:${gateway.address().port}`;
    });
    after(async () => {
      userConfig.requireGateway = originalRequired;
      if (gateway) await new Promise((resolve) => gateway.close(resolve));
      app?.locals.userProxy.close();
      app?.locals.adminProxy.close();
      app?.locals.searchProxy.close();
      app?.locals.inventoryProxy.close();
      app?.locals.bookingProxy.close();
      app?.locals.paymentProxy.close();
      if (upstream) await new Promise((resolve) => upstream.close(resolve));
      if (account) {
        await prisma.user.deleteMany({ where: { id: account.id } });
        await gatewayRedis.redisClient.del(`userservice:profile:${account.id}`);
      }

      if (sessionIds.size) {
        await gatewayRedis.redisClient.del(
          [...sessionIds].map((id) => `userservice:session:${id}`),
        );
      }

      for await (const keys of gatewayRedis.redisClient.scanIterator({
        MATCH: `${scope}*`,
        COUNT: 100,
      })) {
        if (keys.length) await gatewayRedis.redisClient.del(keys);
      }

      await prisma.$disconnect();
      if (userRedis.redisClient.isOpen) userRedis.redisClient.destroy();
      if (gatewayRedis.redisClient.isOpen) gatewayRedis.redisClient.destroy();
    });

    async function request(path, { method = 'POST', body, cookies = {} } = {}) {
      const response = await fetch(gatewayUrl + '/api/v1/auth' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: Object.entries(cookies)
            .map(([key, value]) => `${key}=${value}`)
            .join('; '),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });

      const received = {};
      const lines = response.headers.getSetCookie();
      for (const line of lines) {
        const pair = line.split(';')[0];
        const index = pair.indexOf('=');
        const value = decodeURIComponent(pair.slice(index + 1));
        received[pair.slice(0, index)] = value;
        const claims = jwt.decode(value);
        if (claims?.sid) sessionIds.add(claims.sid);
      }

      return {
        status: response.status,
        body: await response.json(),
        cookies: received,
        rawCookies: lines,
      };
    }

    async function signIn() {
      const response = await request('/login', { body: { email: account.email, password } });
      assert.equal(response.status, 200);
      return response;
    }

    it('logs in through the gateway, caches the profile, refreshes cookies, and logs out', async () => {
      const signedIn = await signIn();
      assert.equal(signedIn.body.user.id, account.id);
      assert.equal('passwordHash' in signedIn.body.user, false);
      assert.equal(signedIn.rawCookies.length, 2);
      assert.ok(signedIn.rawCookies.every((line) => line.includes('HttpOnly')));
      assert.deepEqual(
        JSON.parse(await gatewayRedis.redisClient.get(`userservice:profile:${account.id}`)),
        signedIn.body.user,
      );
      assert.equal(
        (await request('/me', { method: 'GET', cookies: signedIn.cookies })).status,
        200,
      );
      const updated = await request('/refresh', { cookies: signedIn.cookies });
      assert.equal(updated.status, 200);
      assert.notEqual(updated.cookies.accessToken, signedIn.cookies.accessToken);
      assert.notEqual(updated.cookies.refreshToken, signedIn.cookies.refreshToken);
      assert.equal((await request('/logout', { cookies: updated.cookies })).status, 200);
      assert.equal((await request('/me', { method: 'GET', cookies: updated.cookies })).status, 401);
      assert.equal(await gatewayRedis.redisClient.exists(`userservice:profile:${account.id}`), 0);
    });

    it('enforces refresh-token reuse revocation on subsequent gateway requests', async () => {
      const signedIn = await signIn();
      const rotated = await request('/refresh', { cookies: signedIn.cookies });
      assert.equal(rotated.status, 200);
      assert.equal((await request('/refresh', { cookies: signedIn.cookies })).status, 401);
      assert.equal((await request('/me', { method: 'GET', cookies: rotated.cookies })).status, 401);
    });

    it('blocks direct bypass and requires gateway identity instead of rechecking access JWTs', async () => {
      const direct = await fetch(upstreamUrl + '/api/v1/auth/me');
      assert.equal(direct.status, 403);
      await direct.text();

      const internal = await fetch(upstreamUrl + '/api/v1/auth/me', {
        headers: { 'X-Gateway-Key': config.gatewaySharedSecret, Cookie: 'accessToken=invalid' },
      });

      assert.equal(internal.status, 401);
      await internal.text();

      const trusted = await fetch(upstreamUrl + '/api/v1/auth/me', {
        headers: {
          'X-Gateway-Key': config.gatewaySharedSecret,
          'X-User-ID': account.id,
          'X-Session-ID': randomUUID(),
          Cookie: 'accessToken=invalid',
        },
      });

      assert.equal(trusted.status, 200);
      assert.equal((await trusted.json()).user.id, account.id);
    });

    it('revokes the session on access-only logout using gateway identity', async () => {
      const signedIn = await signIn();
      const cookies = { accessToken: signedIn.cookies.accessToken };
      assert.equal((await request('/logout', { cookies })).status, 200);
      assert.equal((await request('/me', { method: 'GET', cookies })).status, 401);
    });

    it('uses the refresh cookie for logout when access has expired and allows repeated logout', async () => {
      const signedIn = await signIn();
      assert.equal(
        (await request('/logout', { cookies: { ...signedIn.cookies, accessToken: 'expired' } }))
          .status,
        200,
      );
      assert.equal(
        (await request('/me', { method: 'GET', cookies: signedIn.cookies })).status,
        401,
      );
      assert.equal((await request('/logout')).status, 200);
    });

    it('passes incorrect-password errors through without opening the circuit', async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const response = await request('/login', {
          body: { email: account.email, password: 'incorrect password' },
        });

        assert.equal(response.status, 401);
      }

      assert.equal(app.locals.userProxy.state(), 'closed');
    });
  },
);
