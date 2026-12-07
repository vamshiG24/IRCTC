const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');

// Gmail SMTP is stubbed below: these integration tests never send real emails.
process.env.GMAIL_APP_PASSWORD = 'testpassword1234';
process.env.GMAIL_USER = 'otp-tests@gmail.com';
process.env.OTP_SECRET = 'test-only-otp-secret-with-more-than-32-characters';

const mailer = require('../config/mailer');
const config = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { sendOtp, verifyOtp } = require('../utils/email');

describe('signup email OTPs with Redis', { timeout: 30000 }, () => {
  const originalSend = mailer.sendMail;
  let messages;

  before(async () => {
    logger.silent = true;
    await connectRedis();
  });

  beforeEach(() => {
    messages = [];
    mailer.sendMail = async (message) => {
      messages.push(message);
      return { accepted: [message.to] };
    };
  });

  after(() => {
    mailer.sendMail = originalSend;
    if (redisClient.isOpen) redisClient.destroy();
  });

  function challenge(t) {
    const email = `otp-test-${randomUUID()}@example.com`;
    const hash = createHash('sha256').update(email).digest('hex');
    const prefix = `userservice:signup-otp:{${hash}}`;
    const keys = [`${prefix}:code`, `${prefix}:cooldown`];
    t.after(async () => { await redisClient.del(keys); });
    return { email, keys };
  }

  function deliveredCode() {
    const code = messages.at(-1).text.match(/\b\d{6}\b/);
    assert.ok(code, 'email contains a six-digit code');
    return code[0];
  }

  it('sends a code, stores no plaintext OTP, and consumes it after verification', async (t) => {
    const { email, keys } = challenge(t);
    const result = await sendOtp(`  ${email.toUpperCase()}  `);
    const otp = deliveredCode();

    assert.deepEqual(result, { expiresIn: 300 });
    assert.equal(messages[0].to, email);
    assert.equal(messages[0].from.address, process.env.GMAIL_USER);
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

  it('clears a failed delivery so the user can retry immediately', async (t) => {
    const { email } = challenge(t);
    mailer.sendMail = async () => { throw new Error('Simulated Gmail SMTP failure'); };
    await assert.rejects(sendOtp(email), (error) => error.statusCode === 502);

    mailer.sendMail = async (message) => {
      messages.push(message);
      return { accepted: [message.to] };
    };
    await sendOtp(email);
    assert.equal(await verifyOtp(email, deliveredCode()), true);
  });

  it('clears the challenge when SMTP does not accept the recipient', async (t) => {
    const { email, keys } = challenge(t);
    mailer.sendMail = async () => ({ accepted: [], rejected: [email] });

    await assert.rejects(sendOtp(email), (error) => error.statusCode === 502);
    assert.equal(await redisClient.exists(keys[0]), 0);
    assert.equal(await redisClient.exists(keys[1]), 0);
  });

  it('does not erase a newer code when an older delivery fails', async (t) => {
    const { email, keys } = challenge(t);
    let rejectFirst;
    let signalFirst;
    const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
    const firstDelivery = new Promise((resolve, reject) => { rejectFirst = reject; });
    let callCount = 0;
    mailer.sendMail = async (message) => {
      messages.push(message);
      callCount += 1;
      if (callCount === 1) {
        signalFirst();
        return firstDelivery;
      }
      return { accepted: [message.to] };
    };

    const firstResult = assert.rejects(sendOtp(email), (error) => error.statusCode === 502);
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
    await assert.rejects(sendOtp(['first@example.com', 'second@example.com']), (error) => error.statusCode === 400);
    assert.equal(await verifyOtp(email, '12345'), false);
    assert.equal(await verifyOtp(email, 123456), false);
    assert.equal(await verifyOtp(email, '123456'), false);
    assert.equal(messages.length, 0);
  });

  it('fails clearly when Gmail SMTP or the OTP secret is missing', async (t) => {
    const { email } = challenge(t);
    const appPassword = config.gmailAppPassword;
    const secret = config.otpSecret;
    t.after(() => {
      config.gmailAppPassword = appPassword;
      config.otpSecret = secret;
    });

    config.gmailAppPassword = '';
    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    config.gmailAppPassword = appPassword;
    config.otpSecret = '';
    await assert.rejects(sendOtp(email), (error) => error.statusCode === 503);
    assert.equal(messages.length, 0);
  });
});
