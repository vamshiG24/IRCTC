const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, beforeEach, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { createEmailHandler, NotificationError } = require('../services/email');
const { OTP_EMAIL, WELCOME_EMAIL, notificationEvent, encryptOtp } = require('../../shared/notifications');

describe('notification email delivery with Redis and stubbed SMTP', () => {
  const eventIds = [];
  const settings = { ...config, gmailUser: 'test@gmail.com', notificationEncryptionKey: 'b'.repeat(64) };
  let messages;
  let mailer;
  let handle;
  before(async () => { logger.silent = true; await connectRedis(); });
  beforeEach(() => {
    messages = [];
    mailer = { sendMail: async (message) => { messages.push(message); return { accepted: [message.to] }; } };
    handle = createEmailHandler({ redisClient, mailer, config: settings, logger, wait: async () => {} });
  });
  after(async () => {
    const keys = eventIds.flatMap((id) => [`notificationservice:processed:${id}`, `notificationservice:lock:${id}`]);
    if (keys.length) await redisClient.del(keys);
    if (redisClient.isOpen) redisClient.destroy();
  });
  function event(type = WELCOME_EMAIL) {
    const id = randomUUID();
    eventIds.push(id);
    return notificationEvent(type, type === OTP_EMAIL ? {
      email: 'test@example.com', otp: encryptOtp('042891', settings.notificationEncryptionKey, id),
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    } : { email: 'test@example.com', firstName: 'Alex', userId: randomUUID() }, id);
  }

  it('decrypts an OTP only for delivery and keeps the code out of the event', async () => {
    const input = event(OTP_EMAIL);
    assert.equal(JSON.stringify(input).includes('042891'), false);
    assert.deepEqual(await handle(input), { status: 'sent' });
    assert.match(messages[0].text, /042891/);
    assert.equal(messages[0].to, input.data.email);
  });
  it('escapes names in the welcome HTML', async () => {
    const input = event();
    input.data.firstName = '<script>alert(1)</script>';
    await handle(input);
    assert.match(messages[0].html, /&lt;script&gt;/);
    assert.equal(messages[0].html.includes('<script>'), false);
  });
  it('skips redelivery of an already accepted event', async () => {
    const input = event();
    await handle(input);
    assert.deepEqual(await handle(input), { status: 'duplicate' });
    assert.equal(messages.length, 1);
  });
  it('does not deliver an expired OTP', async () => {
    const input = event(OTP_EMAIL);
    input.occurredAt = new Date(Date.now() - 301000).toISOString();
    input.data.expiresAt = new Date(Date.now() - 1000).toISOString();
    assert.deepEqual(await handle(input), { status: 'expired' });
    assert.equal(messages.length, 0);
  });
  it('retries a temporary SMTP failure without changing the message ID', async () => {
    const input = event();
    let attempts = 0;
    mailer.sendMail = async (message) => {
      attempts += 1;
      messages.push(message);
      if (attempts < 3) throw new Error('private SMTP details');
      return { accepted: [message.to] };
    };
    await handle(input);
    assert.equal(attempts, 3);
    assert.equal(new Set(messages.map((message) => message.messageId)).size, 1);
  });
  it('raises a sanitized delivery error after three failures and releases the lock', async () => {
    const input = event();
    let attempts = 0;
    mailer.sendMail = async () => { attempts += 1; throw new Error('secret password and message'); };
    await assert.rejects(handle(input), (error) => error instanceof NotificationError && error.code === 'EMAIL_DELIVERY_FAILED' && !error.message.includes('secret'));
    assert.equal(attempts, 3);
    assert.equal(await redisClient.exists(`notificationservice:processed:${input.id}`), 0);
    assert.equal(await redisClient.exists(`notificationservice:lock:${input.id}`), 0);
  });
  it('does not treat SMTP rejection as success', async () => {
    const input = event();
    mailer.sendMail = async () => ({ accepted: [] });
    await assert.rejects(handle(input), (error) => error.code === 'EMAIL_DELIVERY_FAILED');
  });
  it('prevents simultaneous processing of one event', async () => {
    const input = event();
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    mailer.sendMail = async (message) => { messages.push(message); await blocked; return { accepted: [message.to] }; };
    const first = handle(input);
    while (!messages.length) await delay(5);
    try { await assert.rejects(handle(input), /being processed/); }
    finally { release(); }
    await first;
    assert.equal(messages.length, 1);
  });
  it('rejects a tampered ciphertext or an OTP copied to a different event', async () => {
    const first = event(OTP_EMAIL);
    const second = event(OTP_EMAIL);
    second.data.otp = first.data.otp;
    await assert.rejects(handle(second), (error) => error.code === 'INVALID_ENCRYPTED_OTP');
    first.data.otp.tag = '0'.repeat(32);
    await assert.rejects(handle(first), (error) => error.code === 'INVALID_ENCRYPTED_OTP');
    assert.equal(messages.length, 0);
  });
  it('rejects invalid email addresses, event versions, types, names, and expiry times', async () => {
    for (const change of [
      (input) => { input.version = 2; },
      (input) => { input.type = 'unknown'; },
      (input) => { input.data.email = 'a@example.com\r\nBcc: victim@example.com'; },
      (input) => { input.data.firstName = ' '; },
      (input) => { input.occurredAt = 'invalid'; },
    ]) {
      const input = event();
      change(input);
      await assert.rejects(handle(input), (error) => error instanceof NotificationError);
    }
    const input = event(OTP_EMAIL);
    input.data.expiresAt = new Date(Date.now() + 3600000).toISOString();
    await assert.rejects(handle(input), (error) => error.code === 'INVALID_OTP_EXPIRY');
    assert.equal(messages.length, 0);
  });
  it('does not retry SMTP when recording a successful delivery fails', async () => {
    const input = event();
    const failingRedis = Object.create(redisClient);
    failingRedis.exists = (...args) => redisClient.exists(...args);
    failingRedis.eval = (...args) => redisClient.eval(...args);
    failingRedis.set = async (key, ...args) => {
      if (key.startsWith('notificationservice:processed:')) throw new Error('Redis unavailable');
      return redisClient.set(key, ...args);
    };
    const handler = createEmailHandler({ redisClient: failingRedis, mailer, config: settings, logger });
    await assert.rejects(handler(input), /Redis unavailable/);
    assert.equal(messages.length, 1);
  });
});
