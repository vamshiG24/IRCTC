const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');

// Kafka publication is stubbed below: these integration tests never send real emails.
process.env.NOTIFICATION_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.OTP_SECRET = 'test-only-otp-secret-with-more-than-32-characters';

const notifications = require('../events/notificationProducer');
const { decryptOtp } = require('../../shared/notifications');
const config = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { sendOtp, verifyOtp } = require('../utils/email');

describe('signup email OTPs with Redis', { timeout: 30000 }, () => {
  const originalSend = notifications.publishNotification;
  let messages;

  before(async () => {
    logger.silent = true;
    await connectRedis();
  });

  beforeEach(() => {
    messages = [];
    notifications.publishNotification = async (message) => {
      messages.push(message);
    };
  });

  after(() => {
    notifications.publishNotification = originalSend;
    if (redisClient.isOpen) redisClient.destroy();
  });

  function challenge(t) {
    const email = `otp-test-${randomUUID()}@example.com`;
    const hash = createHash('sha256').update(email).digest('hex');
    const prefix = `userservice:signup-otp:{${hash}}`;
    const keys = [`${prefix}:code`, `${prefix}:cooldown`];
    t.after(async () => {
      await redisClient.del(keys);
    });
    return { email, keys };
  }

  function deliveredCode() {
    const event = messages.at(-1);
    const code = decryptOtp(event.data.otp, config.notificationEncryptionKey, event.id);
    assert.match(code, /^\d{6}$/);
    return code;
  }

  it('sends a code, stores no plaintext OTP, and consumes it after verification', async (t) => {
    const { email, keys } = challenge(t);
    const result = await sendOtp(`  ${email.toUpperCase()}  `);
    const otp = deliveredCode();

    assert.deepEqual(result, { expiresIn: 300 });
    assert.equal(messages[0].data.email, email);
    assert.equal(messages[0].type, 'signup.otp.requested');
    assert.equal(JSON.stringify(messages[0]).includes(otp), false);
    const stored = await redisClient.hGetAll(keys[0]);
    assert.equal(stored.digest.length, 64);
    assert.equal(Object.values(stored).includes(otp), false);
    const ttl = await redisClient.ttl(keys[0]);
    assert.ok(ttl > 0 && ttl <= 300);

    assert.equal(await verifyOtp(email, otp), true);
    assert.equal(await verifyOtp(email, otp), false);
  });

  it('allows only one simultaneous send for the same email', async (t) => {
    const { email } = challenge(t);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => sendOtp(email)));

    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(rejected.length, 5);
    for (const result of rejected) {
      assert.equal(result.reason.statusCode, 429);
      assert.ok(result.reason.retryAfter > 0 && result.reason.retryAfter <= 60);
    }

    assert.equal(messages.length, 1);
  });

  it('rejects a wrong code while allowing a later correct attempt', async (t) => {
    const { email } = challenge(t);
    await sendOtp(email);
    const otp = deliveredCode();
    const wrong = ((Number(otp) + 1) % 1000000).toString().padStart(6, '0');

    assert.equal(await verifyOtp(email, wrong), false);
    assert.equal(await verifyOtp(email, otp), true);
  });

  it('invalidates the code after five incorrect attempts', async (t) => {
    const { email } = challenge(t);
    await sendOtp(email);
    const otp = deliveredCode();
    const wrong = ((Number(otp) + 1) % 1000000).toString().padStart(6, '0');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(await verifyOtp(email, wrong), false);
    }

    assert.equal(await verifyOtp(email, otp), false);
  });

  it('rejects an expired code', async (t) => {
    const { email, keys } = challenge(t);
    await sendOtp(email);
    const otp = deliveredCode();
    await redisClient.expire(keys[0], 0);

    assert.equal(await verifyOtp(email, otp), false);
  });

  it('allows only one successful concurrent verification', async (t) => {
    const { email } = challenge(t);
    await sendOtp(email);
    const otp = deliveredCode();
    const results = await Promise.all(Array.from({ length: 8 }, () => verifyOtp(email, otp)));

    assert.equal(results.filter(Boolean).length, 1);
  });

  it('clears a failed publication so the user can retry immediately', async (t) => {
    const { email } = challenge(t);
    notifications.publishNotification = async () => {
      throw new Error('Simulated Kafka publication failure');
    };

    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);

    notifications.publishNotification = async (message) => {
      messages.push(message);
    };

    await sendOtp(email);
    assert.equal(await verifyOtp(email, deliveredCode()), true);
  });

  it('clears the challenge when Kafka rejects the publication', async (t) => {
    const { email, keys } = challenge(t);
    notifications.publishNotification = async () => {
      throw new Error('Kafka rejected the publication');
    };

    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    assert.equal(await redisClient.exists(keys[0]), 0);
    assert.equal(await redisClient.exists(keys[1]), 0);
  });

  it('does not erase a newer code when an older publication fails', async (t) => {
    const { email, keys } = challenge(t);
    let rejectFirst;
    let signalFirst;

    const firstStarted = new Promise((resolve) => {
      signalFirst = resolve;
    });
    const firstDelivery = new Promise((resolve, reject) => {
      rejectFirst = reject;
    });

    let callCount = 0;
    notifications.publishNotification = async (message) => {
      messages.push(message);
      callCount += 1;
      if (callCount === 1) {
        signalFirst();
        return firstDelivery;
      }
    };

    const firstResult = assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    await firstStarted;
    await redisClient.expire(keys[1], 0);
    await sendOtp(email);
    const newestOtp = deliveredCode();
    rejectFirst(new Error('Older delivery failed'));
    await firstResult;

    assert.equal(await verifyOtp(email, newestOtp), true);
  });

  it('validates input and handles missing OTPs', async (t) => {
    const { email } = challenge(t);
    await assert.rejects(sendOtp('invalid-email'), (error) => error.statusCode === 400);
    await assert.rejects(
      sendOtp(['first@example.com', 'second@example.com']),
      (error) => error.statusCode === 400,
    );
    assert.equal(await verifyOtp(email, '12345'), false);
    assert.equal(await verifyOtp(email, 123456), false);
    assert.equal(await verifyOtp(email, '123456'), false);
    assert.equal(messages.length, 0);
  });

  it('fails clearly when the encryption key or OTP secret is missing', async (t) => {
    const { email } = challenge(t);
    const encryptionKey = config.notificationEncryptionKey;
    const secret = config.otpSecret;
    t.after(() => {
      config.notificationEncryptionKey = encryptionKey;
      config.otpSecret = secret;
    });

    config.notificationEncryptionKey = '';
    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    config.notificationEncryptionKey = encryptionKey;
    config.otpSecret = '';
    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    assert.equal(messages.length, 0);
  });
});
