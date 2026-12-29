const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { before, after, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createApp } = require('../app');
const baseConfig = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');

describe('API gateway authentication, routing, and circuit breakers', { timeout: 60000 }, () => {
  const scope = `apigateway:test:${randomUUID()}:`;
  const sessions = new Set();
  before(async () => {
    logger.silent = true;
    await connectRedis();
  });
  after(async () => {
    for await (const keys of redisClient.scanIterator({ MATCH: `${scope}*`, COUNT: 100 })) {
      if (keys.length) await redisClient.del(keys);
    }

    if (sessions.size) {
      await redisClient.del([...sessions].map((id) => `userservice:session:${id}`));
    }

    if (redisClient.isOpen) redisClient.destroy();
  });

  async function listen(app) {
    const server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    return server;
  }

  async function close(server) {
    if (server.listening) {
      const ended = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await ended;
    }
  }

  async function fixture(t, overrides = {}, customRedis = redisClient) {
    const state = {
      status: 200,
      waitMs: 0,
      cookies: null,
      html: false,
      responseSize: 0,
      healthy: true,
    };

    const seen = [];
    const upstream = express();
    upstream.use(express.raw({ type: () => true, limit: '2mb' }));
    upstream.get(['/health', '/ready'], (req, res) =>
      res.status(state.healthy ? 200 : 503).json({ status: state.healthy ? 'ok' : 'unavailable' }),
    );
    upstream.use(async (req, res) => {
      seen.push({
        path: req.originalUrl,
        method: req.method,
        headers: { ...req.headers },
        body: req.body?.toString(),
      });
      if (req.path === '/internal/auth/authorization') {
        return res.json({ userId: req.get('X-User-ID'), role: 'ADMIN' });
      }

      if (state.waitMs) await delay(state.waitMs);
      if (res.destroyed) return;
      if (state.cookies) res.setHeader('Set-Cookie', state.cookies);
      if (state.html) {
        res.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
        res.set('Content-Security-Policy', "script-src 'self' https://accounts.google.com/gsi/");
        return res.type('html').send('<h1>Google test page</h1>');
      }

      if (state.responseSize) return res.send('x'.repeat(state.responseSize));
      res.status(state.status).json({ message: 'Upstream response', path: req.originalUrl });
    });
    const upstreamServer = await listen(upstream);

    const config = {
      ...baseConfig,
      nodeEnv: 'development',
      trustProxy: false,
      userServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      adminServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      searchServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      inventoryServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      bookingServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      paymentServiceUrl: `http://localhost:${upstreamServer.address().port}`,
      accessTokenSecret: randomBytes(48).toString('hex'),
      gatewaySharedSecret: randomBytes(48).toString('hex'),
      rateLimitMax: 1000,
      authRateLimitMax: 1000,
      upstreamTimeoutMs: 1000,
      circuitMinRequests: 3,
      circuitResetTimeoutMs: 150,
      circuitWindowMs: 1000,
      ...overrides,
    };
    const app = createApp({
      config,
      redisClient: customRedis,
      logger,
      rateLimitPrefix: `${scope}${randomUUID()}:`,
    });

    const server = await listen(app);
    t.after(async () => {
      await close(server);
      app.locals.userProxy.close();
      app.locals.adminProxy.close();
      app.locals.searchProxy.close();
      app.locals.inventoryProxy.close();
      app.locals.bookingProxy.close();
      app.locals.paymentProxy.close();
      await close(upstreamServer);
    });

    async function request(path, { method = 'GET', body, cookies, headers = {} } = {}) {
      const result = await fetch(`http://localhost:${server.address().port}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(cookies ? { Cookie: cookies } : {}),
          ...headers,
        },
        body:
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });

      const text = await result.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }

      return { status: result.status, headers: result.headers, body: data };
    }

    return { app, config, state, seen, request, upstreamServer };
  }

  async function access(config, changes = {}, options = {}) {
    const claims = {
      sub: randomUUID(),
      sid: randomUUID(),
      jti: randomUUID(),
      tokenType: 'access',
      ...changes,
    };

    sessions.add(claims.sid);
    await redisClient.set(
      `userservice:session:${claims.sid}`,
      JSON.stringify({ userId: claims.sub, refreshHash: 'test-hash' }),
      { EX: 60 },
    );

    const token = jwt.sign(claims, config.accessTokenSecret, {
      algorithm: 'HS256',
      issuer: 'irctc-userservice',
      audience: 'irctc-api',
      expiresIn: 900,
      ...options,
    });

    return { token, claims };
  }

  it('proxies public login with the original path, query, and JSON bytes', async (t) => {
    const f = await fixture(t);
    const body = '{ "email": "test@example.com", "password": "spaces preserved" }';
    const result = await f.request('/api/v1/auth/login?source=postman', { method: 'POST', body });
    assert.equal(result.status, 200);
    assert.equal(f.seen[0].path, '/api/v1/auth/login?source=postman');
    assert.equal(f.seen[0].body, body);
  });

  it('gives visitors behind the trusted proxy separate limits and ignores untrusted addresses', async (t) => {
    const visit = (f, ip) =>
      f.request('/api/v1/search/stations', { headers: { 'X-Forwarded-For': ip } });

    const trusted = await fixture(t, { trustProxy: 'loopback', rateLimitMax: 1 });
    assert.notEqual((await visit(trusted, '203.0.113.1')).status, 429);
    assert.equal((await visit(trusted, '203.0.113.1')).status, 429);
    assert.notEqual((await visit(trusted, '203.0.113.2')).status, 429);
    const direct = await fixture(t, { trustProxy: '172.30.250.10', rateLimitMax: 1 });
    assert.notEqual((await visit(direct, '203.0.113.1')).status, 429);
    assert.equal((await visit(direct, '203.0.113.2')).status, 429);
  });

  it('preserves both Set-Cookie headers and cookie paths', async (t) => {
    const f = await fixture(t);
    f.state.cookies = [
      'accessToken=access; Path=/; HttpOnly; SameSite=Lax',
      'refreshToken=refresh; Path=/api/v1/auth; HttpOnly; SameSite=Lax',
    ];
    const result = await f.request('/api/v1/auth/login', { method: 'POST', body: {} });
    assert.deepEqual(result.headers.getSetCookie(), f.state.cookies);
  });

  it('requires a valid cookie access token and active Redis session for /me', async (t) => {
    const f = await fixture(t);
    assert.equal((await f.request('/api/v1/auth/me')).status, 401);
    const { token, claims } = await access(f.config);
    const cookies = `accessToken=${token}`;
    assert.equal((await f.request('/api/v1/auth/me', { cookies })).status, 200);
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0].headers['x-user-id'], claims.sub);
    assert.equal(f.seen[0].headers['x-session-id'], claims.sid);
    await redisClient.del(`userservice:session:${claims.sid}`);
    assert.equal((await f.request('/api/v1/auth/me', { cookies })).status, 401);
    assert.equal(f.seen.length, 1);
  });

  it('rejects expired, forged, wrong-type, wrong-audience, and malformed claims', async (t) => {
    const f = await fixture(t);
    const valid = await access(f.config);

    const tokens = [
      'not-a-token',
      valid.token.slice(0, -8) + 'tampered',
      (await access(f.config, { tokenType: 'refresh' })).token,
      (await access(f.config, {}, { audience: 'wrong-api' })).token,
      (await access(f.config, {}, { issuer: 'wrong-issuer' })).token,
      (await access(f.config, {}, { algorithm: 'HS384' })).token,
      (await access(f.config, { jti: 'not-a-uuid' })).token,
      (await access(f.config, { sid: [randomUUID()] })).token,
      (await access(f.config, {}, { expiresIn: -1 })).token,
      jwt.sign(
        {
          sub: valid.claims.sub,
          sid: valid.claims.sid,
          jti: valid.claims.jti,
          tokenType: 'access',
        },
        f.config.accessTokenSecret,
        { issuer: 'irctc-userservice', audience: 'irctc-api' },
      ),
    ];

    for (const token of tokens) {
      assert.equal(
        (await f.request('/api/v1/auth/me', { cookies: `accessToken=${token}` })).status,
        401,
      );
    }

    assert.equal(
      (await f.request('/api/v1/auth/me', { headers: { Authorization: `Bearer ${valid.token}` } }))
        .status,
      401,
    );
    assert.equal(f.seen.length, 0);
  });

  it('rejects sessions belonging to a different user and corrupted session records', async (t) => {
    const f = await fixture(t);
    const { token, claims } = await access(f.config);
    for (const value of [JSON.stringify({ userId: randomUUID() }), '{bad json']) {
      await redisClient.set(`userservice:session:${claims.sid}`, value, { EX: 60 });
      assert.equal(
        (await f.request('/api/v1/auth/me', { cookies: `accessToken=${token}` })).status,
        401,
      );
    }

    assert.equal(f.seen.length, 0);
  });

  it('delegates refresh and idempotent logout even when the access token is expired', async (t) => {
    const f = await fixture(t);
    for (const route of ['refresh', 'logout']) {
      const result = await f.request(`/api/v1/auth/${route}`, {
        method: 'POST',
        cookies: 'accessToken=expired; refreshToken=refresh',
      });

      assert.equal(result.status, 200);
      assert.match(f.seen.at(-1).headers.cookie, /refreshToken=refresh/);
    }
  });

  it('strips client identity and forwarding headers and generates trusted gateway headers', async (t) => {
    const f = await fixture(t);

    const result = await f.request('/api/v1/auth/login', {
      method: 'POST',
      body: {},
      headers: {
        'X-User-ID': 'forged-user',
        'X-Session-ID': 'forged-session',
        'X-Gateway-Key': 'forged-key',
        'X-Request-ID': 'forged-id',
        'X-Forwarded-For': '203.0.113.1',
        'X-Forwarded-Proto': 'https',
      },
    });

    assert.equal(result.status, 200);
    const headers = f.seen[0].headers;
    assert.equal(headers['x-user-id'], undefined);
    assert.equal(headers['x-session-id'], undefined);
    assert.equal(headers['x-gateway-key'], f.config.gatewaySharedSecret);
    assert.notEqual(headers['x-forwarded-for'], '203.0.113.1');
    assert.equal(headers['x-forwarded-proto'], 'http');
    assert.equal(headers['x-request-id'], result.headers.get('x-request-id'));
    assert.notEqual(headers['x-request-id'], 'forged-id');
  });

  it('replaces spoofed identity with access-token claims on protected requests', async (t) => {
    const f = await fixture(t);
    const { token, claims } = await access(f.config);

    const result = await f.request('/api/v1/auth/me', {
      cookies: `accessToken=${token}`,
      headers: {
        'X-User-ID': randomUUID(),
        'X-Session-ID': randomUUID(),
        'X-Gateway-Key': 'forged',
      },
    });

    assert.equal(result.status, 200);
    assert.equal(f.seen[0].headers['x-user-id'], claims.sub);
    assert.equal(f.seen[0].headers['x-session-id'], claims.sid);
    assert.equal(f.seen[0].headers['x-gateway-key'], f.config.gatewaySharedSecret);
  });

  it('allows trusted browser origins with credentials and rejects cross-site writes', async (t) => {
    const f = await fixture(t);

    const allowed = await f.request('/api/v1/auth/login', {
      method: 'POST',
      body: {},
      headers: { Origin: f.config.frontendOrigin },
    });

    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), f.config.frontendOrigin);
    assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
    assert.match(allowed.headers.get('access-control-expose-headers'), /X-Request-ID/i);
    for (const headers of [
      { Origin: 'https://untrusted.example' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      assert.equal(
        (await f.request('/api/v1/auth/logout', { method: 'POST', headers })).status,
        403,
      );
    }

    const preflight = await f.request('/api/v1/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: f.config.frontendOrigin, 'Access-Control-Request-Method': 'POST' },
    });

    assert.equal(preflight.status, 204);
    assert.equal(f.seen.length, 1);
  });

  it('denies unknown routes, wrong methods, and notification HTTP routes', async (t) => {
    const f = await fixture(t);
    for (const [path, method] of [
      ['/api/v1/auth/me/extra', 'GET'],
      ['/api/v1/auth/me/', 'GET'],
      ['/api/v1/auth/login', 'GET'],
      ['/api/v1/notifications/send', 'POST'],
      ['/api/v1/auth/google/link', 'POST'],
    ]) {
      assert.equal((await f.request(path, { method })).status, 404);
    }

    assert.equal(f.seen.length, 0);
  });

  it('limits client requests using Redis and ignores spoofed forwarding IPs', async (t) => {
    const f = await fixture(t, { rateLimitMax: 2 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(
        (
          await f.request('/api/v1/auth/login', {
            method: 'POST',
            headers: { 'X-Forwarded-For': `203.0.113.${attempt + 1}` },
          })
        ).status,
        200,
      );
    }

    const limited = await f.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.99' },
    });

    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(f.seen.length, 2);
  });

  it('applies a separate authentication request budget', async (t) => {
    const f = await fixture(t, { authRateLimitMax: 1 });
    assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 200);
    assert.equal((await f.request('/api/v1/auth/signup/otp', { method: 'POST' })).status, 429);
  });

  it('opens the breaker for upstream 5xx and recovers through a successful half-open probe', async (t) => {
    const f = await fixture(t);
    f.state.status = 500;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 500);
    }

    assert.equal(f.app.locals.userProxy.state(), 'open');
    const blocked = await f.request('/api/v1/auth/login', { method: 'POST' });
    assert.equal(blocked.status, 503);
    assert.ok(blocked.headers.get('retry-after'));
    assert.equal(f.seen.length, 3);
    f.state.status = 200;
    await delay(200);
    assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 200);
    assert.equal(f.app.locals.userProxy.state(), 'closed');
  });

  it('does not count ordinary 4xx errors as circuit failures', async (t) => {
    const f = await fixture(t);
    f.state.status = 401;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 401);
    }

    assert.equal(f.app.locals.userProxy.state(), 'closed');
    assert.equal(f.app.locals.userProxy.breaker.stats.failures, 0);
  });

  it('returns 504 on deadline and never automatically retries the write', async (t) => {
    const f = await fixture(t, { upstreamTimeoutMs: 40 });
    f.state.waitMs = 200;
    assert.equal(
      (await f.request('/api/v1/auth/signup', { method: 'POST', body: {} })).status,
      504,
    );
    assert.equal(f.seen.length, 1);
  });

  it('returns 502 for an unreachable user service', async (t) => {
    const f = await fixture(t);
    await close(f.upstreamServer);
    assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 502);
  });

  it('enforces response-size and request-body limits', async (t) => {
    const f = await fixture(t, { upstreamMaxResponseBytes: 32 });
    f.state.responseSize = 1000;
    assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 502);

    const large = await f.request('/api/v1/auth/signup', {
      method: 'POST',
      body: { value: 'x'.repeat(65536) },
    });

    assert.equal(large.status, 413);
  });

  it('allows public inventory reads, requires authentication for cancellation, and isolates its breaker', async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    assert.equal(
      (
        await f.request(
          '/api/v1/inventory/availability?scheduleId=' +
            id +
            '&originDate=2030-01-07&fromSequence=1&toSequence=3',
        )
      ).status,
      200,
    );
    assert.equal((await f.request('/api/v1/inventory/runs/' + id)).status, 200);
    assert.equal(
      (
        await f.request('/api/v1/inventory/runs/' + id + '/cancel', {
          method: 'POST',
          body: { expectedRevision: 1, reason: 'Test cancellation' },
          headers: { 'X-User-Role': 'ADMIN' },
        })
      ).status,
      401,
    );
    assert.equal((await f.request('/api/v1/inventory/holds', { method: 'POST' })).status, 404);
    f.state.status = 500;
    for (let n = 0; n < 3; n++) await f.request('/api/v1/inventory/runs/' + id);
    assert.equal(f.app.locals.inventoryProxy.state(), 'open');
    assert.equal(f.app.locals.userProxy.state(), 'closed');
    assert.equal(f.app.locals.searchProxy.state(), 'closed');
  });

  it('requires authentication for bookings and forwards idempotency keys to its independent proxy', async (t) => {
    const f = await fixture(t);
    assert.equal((await f.request('/api/v1/bookings')).status, 401);
    const { token } = await access(f.config);
    const key = randomUUID();
    assert.equal(
      (
        await f.request('/api/v1/bookings', {
          method: 'POST',
          cookies: 'accessToken=' + token,
          headers: { 'Idempotency-Key': key },
          body: { runId: randomUUID() },
        })
      ).status,
      200,
    );
    assert.equal(f.seen[0].headers['idempotency-key'], key);
    assert.equal(
      (
        await f.request('/api/v1/bookings/' + randomUUID() + '/pay', {
          method: 'POST',
          cookies: 'accessToken=' + token,
        })
      ).status,
      404,
    );
    f.state.status = 500;
    for (let n = 0; n < 3; n++) {
      await f.request('/api/v1/bookings', { cookies: 'accessToken=' + token });
    }

    assert.equal(f.app.locals.bookingProxy.state(), 'open');
    assert.equal(f.app.locals.inventoryProxy.state(), 'closed');
  });

  it('forwards exact signed webhook bytes and isolates authenticated mock payment routes', async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    const body = '{ "event": "payment.captured" }';

    const signature = 'a'.repeat(64);
    assert.equal(
      (
        await f.request('/api/v1/payments/webhooks/razorpay', {
          method: 'POST',
          body,
          headers: { 'X-Razorpay-Signature': signature, 'X-Razorpay-Event-Id': 'evt_test' },
        })
      ).status,
      200,
    );
    assert.equal(f.seen[0].body, body);
    assert.equal(f.seen[0].headers['x-razorpay-signature'], signature);
    assert.equal(f.seen[0].headers['x-razorpay-event-id'], 'evt_test');
    assert.equal((await f.request('/api/v1/payments/bookings/' + id)).status, 401);
    const { token } = await access(f.config);
    const cookies = 'accessToken=' + token;
    assert.equal(
      (
        await f.request('/api/v1/payments/bookings/' + id + '/mock', {
          method: 'POST',
          cookies,
          body: { outcome: 'success' },
        })
      ).status,
      200,
    );
    assert.equal((await f.request('/api/v1/bookings/' + id + '/ticket', { cookies })).status, 200);
    assert.equal(
      (
        await f.request('/api/v1/bookings/fares', {
          method: 'POST',
          cookies,
          body: { classCode: 'SL' },
        })
      ).status,
      200,
    );
    assert.equal((await f.request('/internal/users/' + id + '/contact', { cookies })).status, 404);
    f.state.status = 500;
    for (let n = 0; n < 3; n++) await f.request('/api/v1/payments/bookings/' + id, { cookies });
    assert.equal(f.app.locals.paymentProxy.state(), 'open');
    assert.equal(f.app.locals.bookingProxy.state(), 'closed');
  });

  it('authenticates checkout callbacks and forwards the exact verification payload', async (t) => {
    const f = await fixture(t);
    const id = randomUUID();

    const path = '/api/v1/payments/bookings/' + id + '/verify';
    assert.equal((await f.request(path, { method: 'POST', body: {} })).status, 401);
    assert.equal(f.seen.length, 0);
    const { token } = await access(f.config);
    const cookies = 'accessToken=' + token;

    const callback = {
      razorpay_order_id: 'order_callback',
      razorpay_payment_id: 'pay_callback',
      razorpay_signature: 'a'.repeat(64),
    };

    assert.equal((await f.request(path, { method: 'POST', cookies, body: callback })).status, 200);
    const forwarded = f.seen.at(-1);
    assert.deepEqual(JSON.parse(forwarded.body), callback);
    assert.equal(forwarded.path, path);
    assert.ok(forwarded.headers['x-user-id']);
    assert.equal(forwarded.headers['x-gateway-key'], f.config.gatewaySharedSecret);
    assert.equal(
      (
        await f.request(path, {
          method: 'POST',
          cookies,
          body: callback,
          headers: { Origin: 'https://untrusted.example' },
        })
      ).status,
      403,
    );
  });

  it('reports readiness using Redis, circuit state, and upstream health', async (t) => {
    const f = await fixture(t);
    assert.equal((await f.request('/')).status, 200);
    assert.equal((await f.request('/health')).status, 200);
    assert.equal((await f.request('/ready')).status, 200);
    f.state.healthy = false;
    assert.equal((await f.request('/ready')).status, 503);
    assert.equal(f.seen.length, 0);
  });

  it('fails closed when Redis authentication or rate limiting is unavailable', async (t) => {
    const unavailable = {
      isReady: false,
      sendCommand: (...args) => redisClient.sendCommand(...args),
    };

    const f = await fixture(t, {}, unavailable);
    assert.equal((await f.request('/health')).status, 200);
    assert.equal((await f.request('/ready')).status, 503);
    assert.equal((await f.request('/api/v1/auth/login', { method: 'POST' })).status, 503);
    assert.equal(f.seen.length, 0);
  });

  it('handles a session-store read failure as 503 without forwarding /me', async (t) => {
    const failing = {
      isReady: true,
      sendCommand: (...args) => redisClient.sendCommand(...args),
      get: async () => {
        throw new Error('Store unavailable');
      },
    };

    const f = await fixture(t, {}, failing);
    const { token } = await access(f.config);
    assert.equal(
      (await f.request('/api/v1/auth/me', { cookies: `accessToken=${token}` })).status,
      503,
    );
    assert.equal(f.seen.length, 0);
  });

  it('proxies the development Google page and preserves its popup security headers', async (t) => {
    const f = await fixture(t);
    f.state.html = true;
    const result = await f.request('/auth/google-test');
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
    assert.match(result.headers.get('content-security-policy'), /accounts.google.com/);
    assert.equal((await f.request('/auth/google-test/assets/google-auth.js')).status, 200);
    const production = await fixture(t, { nodeEnv: 'production' });
    assert.equal((await production.request('/auth/google-test')).status, 404);
  });
});
