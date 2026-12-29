const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const express = require('express');
const argon2 = require('argon2');

process.env.NOTIFICATION_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.OTP_SECRET = 'test-only-signup-secret-with-more-than-32-characters';

const notifications = require('../events/notificationProducer');
const { decryptOtp } = require('../../shared/notifications');
const config = require('../config');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { sendSignupOtp, signup } = require('../controllers/auth.controller');
const errorHandler = require('../middleware/errorHandler');
const createAuthRateLimiter = require('../middleware/authRateLimit');

describe('signup HTTP handlers with PostgreSQL and Redis', { timeout: 30000 }, () => {
  const originalSend = notifications.publishNotification;
  const rateScope = `test-signup-${randomUUID()}`;
  let server;
  let baseUrl;
  let messages;

  before(async () => {
    logger.silent = true;
    await connectRedis();
    await prisma.$connect();
    const app = express();
    app.use(express.json());
    app.post('/api/v1/auth/signup/otp', sendSignupOtp);
    app.post('/api/v1/auth/signup', signup);
    // Two independent limiter instances must share the same Redis counter.
    app.post('/limited-a', createAuthRateLimiter(rateScope, 1), (req, res) => res.sendStatus(204));
    app.post('/limited-b', createAuthRateLimiter(rateScope, 1), (req, res) => res.sendStatus(204));
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    baseUrl = `http://localhost:${server.address().port}`;
  });

  beforeEach(() => {
    messages = [];
    // A stubbed provider is used for every test: no real emails are sent.
    notifications.publishNotification = async (message) => {
      messages.push(message);
    };
  });

  after(async () => {
    notifications.publishNotification = originalSend;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (redisClient.isReady) {
      for await (const keys of redisClient.scanIterator({
        MATCH: `userservice:rate-limit:${rateScope}:*`,
        COUNT: 100,
      })) {
        if (keys.length) await redisClient.del(keys);
      }
    }

    await prisma.$disconnect();
    if (redisClient.isOpen) redisClient.destroy();
  });

  function account(t) {
    const email = `signup-test-${randomUUID()}@example.com`;
    const hash = createHash('sha256').update(email).digest('hex');
    const prefix = `userservice:signup-otp:{${hash}}`;
    const keys = [`${prefix}:code`, `${prefix}:cooldown`];
    t.after(async () => {
      await prisma.user.deleteMany({ where: { email } });
      await redisClient.del(keys);
    });
    return { email, keys };
  }

  async function post(path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });

    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  async function requestOtp(email) {
    const response = await post('/api/v1/auth/signup/otp', { email });
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, { message: 'Verification email queued', expiresIn: 300 });
    const message = messages.findLast((item) => item.data.email === email.trim().toLowerCase());
    return decryptOtp(message.data.otp, config.notificationEncryptionKey, message.id);
  }

  function signupBody(email, otp) {
    return {
      firstName: 'Alex',
      lastName: 'Kumar',
      email,
      password: 'Correct horse battery 42!',
      otp,
    };
  }

  it('creates a verified account and stores an Argon2id hash without returning it', async (t) => {
    const { email } = account(t);
    const otp = await requestOtp(email);

    const response = await post('/api/v1/auth/signup', {
      ...signupBody(`  ${email.toUpperCase()}  `, otp),
      firstName: '  Alex  ',
      lastName: '  Kumar  ',
      passwordHash: 'client-supplied-hash',
      isEmailVerified: false,
      id: 'client-supplied-id',
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.user.email, email);
    assert.equal(response.body.user.firstName, 'Alex');
    assert.equal(response.body.user.lastName, 'Kumar');
    assert.equal(response.body.user.isEmailVerified, true);
    assert.equal('passwordHash' in response.body.user, false);
    assert.equal('password' in response.body.user, false);
    assert.notEqual(response.body.user.id, 'client-supplied-id');

    const stored = await prisma.user.findUnique({ where: { email } });
    assert.match(stored.passwordHash, /^\$argon2id\$/);
    assert.equal(await argon2.verify(stored.passwordHash, signupBody(email, otp).password), true);
    const events = await prisma.notificationOutbox.findMany({ where: { userId: stored.id } });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.type, 'user.welcome.requested');
    assert.equal(events[0].payload.data.email, email);
    assert.equal(JSON.stringify(events[0].payload).includes(stored.passwordHash), false);
  });

  it('rejects signup without an OTP or with a code belonging to another email', async (t) => {
    const first = account(t);
    const second = account(t);
    const otp = await requestOtp(first.email);
    const missing = await post('/api/v1/auth/signup', signupBody(second.email, undefined));
    const wrongEmail = await post('/api/v1/auth/signup', signupBody(second.email, otp));
    assert.equal(missing.status, 400);
    assert.equal(wrongEmail.status, 400);
    assert.equal(await prisma.user.count({ where: { email: second.email } }), 0);
  });

  it('rejects a wrong OTP and allows a later correct submission', async (t) => {
    const { email } = account(t);
    const otp = await requestOtp(email);
    const wrong = ((Number(otp) + 1) % 1000000).toString().padStart(6, '0');
    assert.equal((await post('/api/v1/auth/signup', signupBody(email, wrong))).status, 400);
    assert.equal(await prisma.user.count({ where: { email } }), 0);
    assert.equal((await post('/api/v1/auth/signup', signupBody(email, otp))).status, 201);
  });

  it('rejects expired OTPs without creating an account', async (t) => {
    const { email, keys } = account(t);
    const otp = await requestOtp(email);
    await redisClient.expire(keys[0], 0);
    assert.equal((await post('/api/v1/auth/signup', signupBody(email, otp))).status, 400);
    assert.equal(await prisma.user.count({ where: { email } }), 0);
  });

  it('requires a password for email signup even though passwordHash is nullable', async (t) => {
    const { email } = account(t);

    const response = await post('/api/v1/auth/signup', {
      ...signupBody(email, '123456'),
      password: undefined,
      isEmailVerified: true,
    });

    assert.equal(response.status, 400);
    assert.match(response.body.error.message, /Password/);
    assert.equal(await prisma.user.count({ where: { email } }), 0);
  });

  it('validates names, email, password length, OTP type, and request body', async (t) => {
    const { email } = account(t);
    const valid = signupBody(email, '123456');

    const cases = [
      [{ ...valid, firstName: ' ' }, /firstName/],
      [{ ...valid, lastName: 'x'.repeat(101) }, /lastName/],
      [{ ...valid, email: 'invalid' }, /email/],
      [{ ...valid, password: 'short' }, /Password/],
      [{ ...valid, password: 'x'.repeat(129) }, /Password/],
      [{ ...valid, otp: 123456 }, /six-digit/],
      [[], /JSON request body/],
    ];

    for (const [body, expectedMessage] of cases) {
      const response = await post('/api/v1/auth/signup', body);
      assert.equal(response.status, 400);
      assert.match(response.body.error.message, expectedMessage);
    }
  });

  it('does not log submitted credentials from malformed JSON', async () => {
    const originalError = logger.error;
    const logged = [];
    logger.error = (...args) => {
      logged.push(args);
    };

    try {
      const response = await fetch(`${baseUrl}/api/v1/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"password":do-not-log-this-secret}',
        signal: AbortSignal.timeout(5000),
      });

      const body = await response.json();
      assert.equal(response.status, 400);
      assert.equal(body.error.message, 'Invalid JSON body');
      assert.equal(JSON.stringify(logged).includes('do-not-log-this-secret'), false);
      assert.equal(logged[0][0], 'Invalid JSON body');
    } finally {
      logger.error = originalError;
    }
  });

  it('protects an existing account, including one without a password hash', async (t) => {
    const { email } = account(t);
    await prisma.user.create({
      data: { firstName: 'Existing', lastName: 'User', email, isEmailVerified: true },
    });
    const request = await post('/api/v1/auth/signup/otp', { email: email.toUpperCase() });
    const signupResponse = await post('/api/v1/auth/signup', signupBody(email, '123456'));
    assert.equal(request.status, 409);
    assert.equal(signupResponse.status, 409);
    assert.equal(messages.length, 0);
    assert.equal((await prisma.user.findUnique({ where: { email } })).passwordHash, null);
  });

  it('creates only one account when the same OTP is submitted concurrently', async (t) => {
    const { email } = account(t);
    const otp = await requestOtp(email);

    const results = await Promise.all([
      post('/api/v1/auth/signup', signupBody(email, otp)),
      post('/api/v1/auth/signup', signupBody(email, otp)),
    ]);

    assert.equal(results.filter((response) => response.status === 201).length, 1);
    assert.ok(results.every((response) => [201, 400, 409].includes(response.status)));
    assert.equal(await prisma.user.count({ where: { email } }), 1);
  });

  it('returns the OTP resend cooldown with Retry-After', async (t) => {
    const { email } = account(t);
    await requestOtp(email);
    const response = await post('/api/v1/auth/signup/otp', { email });
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.equal(messages.length, 1);
  });

  it('handles Kafka failures without creating an account or exposing provider details', async (t) => {
    const { email } = account(t);
    notifications.publishNotification = async () => {
      throw new Error('Private provider response');
    };

    const response = await post('/api/v1/auth/signup/otp', { email });
    assert.equal(response.status, 503);
    assert.equal(response.body.error.message, 'Internal server error');
    assert.equal(await prisma.user.count({ where: { email } }), 0);
  });

  it('shares rate-limit counters across middleware instances', async () => {
    const first = await fetch(`${baseUrl}/limited-a`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });

    await first.text();

    const second = await fetch(`${baseUrl}/limited-b`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });

    const body = await second.json();
    assert.equal(first.status, 204);
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) > 0);
    assert.match(body.error.message, /Too many authentication requests/);
  });
});
