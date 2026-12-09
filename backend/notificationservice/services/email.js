const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { OTP_EMAIL, WELCOME_EMAIL, decryptOtp } = require('../../shared/notifications');

const DEDUP_SECONDS = 7 * 24 * 60 * 60;
const RELEASE_LOCK = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
  return 0
`;

class NotificationError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function validateEvent(event) {
  if (!event || event.version !== 1 || !/^[a-f0-9-]{36}$/i.test(event.id) ||
      ![OTP_EMAIL, WELCOME_EMAIL].includes(event.type) ||
      typeof event.occurredAt !== 'string' || !Number.isFinite(Date.parse(event.occurredAt)) ||
      Date.parse(event.occurredAt) > Date.now() + 60000 ||
      typeof event.data?.email !== 'string' || event.data.email.length > 254 ||
      !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(event.data.email)) {
    throw new NotificationError('INVALID_EVENT');
  }
  if (event.type === OTP_EMAIL && (typeof event.data.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(event.data.expiresAt)) ||
      Date.parse(event.data.expiresAt) <= Date.parse(event.occurredAt) ||
      Date.parse(event.data.expiresAt) > Date.parse(event.occurredAt) + 300000)) {
    throw new NotificationError('INVALID_OTP_EXPIRY');
  }
  if (event.type === WELCOME_EMAIL && (typeof event.data.firstName !== 'string' ||
      !event.data.firstName.trim() || event.data.firstName.length > 100 ||
      !/^[a-f0-9-]{36}$/i.test(event.data.userId))) {
    throw new NotificationError('INVALID_WELCOME_EVENT');
  }
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function renderEmail(event, config) {
  let content;
  if (event.type === OTP_EMAIL) {
    let otp;
    try { otp = decryptOtp(event.data.otp, config.notificationEncryptionKey, event.id); }
    catch { throw new NotificationError('INVALID_ENCRYPTED_OTP'); }
    if (!/^\d{6}$/.test(otp)) throw new NotificationError('INVALID_ENCRYPTED_OTP');
    content = {
      subject: 'Your IRCTC signup verification code',
      text: `Your IRCTC signup verification code is ${otp}. It expires 5 minutes after your request. If you did not request this code, ignore this email.`,
      html: `<p>Your IRCTC signup verification code is:</p><p><strong>${otp}</strong></p><p>It expires 5 minutes after your request. If you did not request this code, ignore this email.</p>`,
    };
  } else {
    const name = event.data.firstName.trim();
    content = {
      subject: 'Welcome to IRCTC Demo',
      text: `Hi ${name}, welcome to IRCTC Demo! Your account is ready. Thanks for joining our learning project.`,
      html: `<p>Hi ${escapeHtml(name)},</p><p>Welcome to IRCTC Demo! Your account is ready.</p><p>Thanks for joining our learning project.</p>`,
    };
  }
  return {
    to: event.data.email,
    from: { address: config.gmailUser, name: config.emailFromName },
    messageId: `<${event.id}@irctc-demo.local>`,
    ...content,
  };
}

function createEmailHandler({ redisClient, mailer, config, logger, wait = delay }) {
  return async function handleEmail(event, heartbeat = async () => {}) {
    validateEvent(event);
    const key = `notificationservice:processed:${event.id}`;
    const lockKey = `notificationservice:lock:${event.id}`;
    if (await redisClient.exists(key)) return { status: 'duplicate' };
    const lock = randomUUID();
    if (!await redisClient.set(lockKey, lock, { NX: true, EX: 300 })) {
      // Infrastructure/concurrent-processing errors are retried by Kafka, not dead-lettered.
      throw new Error('Notification is being processed');
    }
    try {
      if (await redisClient.exists(key)) return { status: 'duplicate' };
      const email = renderEmail(event, config);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (event.type === OTP_EMAIL && Date.parse(event.data.expiresAt) <= Date.now()) {
          await redisClient.set(key, 'expired', { EX: DEDUP_SECONDS });
          logger.info('Expired OTP email skipped', { eventId: event.id });
          return { status: 'expired' };
        }
        await heartbeat();
        let accepted = false;
        try {
          const result = await mailer.sendMail(email);
          accepted = Boolean(result.accepted?.length);
        } catch { /* SMTP errors can include secrets or message contents. */ }
        if (accepted) {
          await redisClient.set(key, 'sent', { EX: DEDUP_SECONDS });
          logger.info('Email accepted by provider', { eventId: event.id, type: event.type });
          return { status: 'sent' };
        }
        logger.warn('Email delivery attempt failed', { eventId: event.id, attempt });
        if (attempt < 3) await wait(1000 * 2 ** (attempt - 1));
      }
      throw new NotificationError('EMAIL_DELIVERY_FAILED');
    } finally {
      await redisClient.eval(RELEASE_LOCK, { keys: [lockKey], arguments: [lock] });
    }
  };
}

module.exports = { createEmailHandler, validateEvent, renderEmail, NotificationError };
