const { createHash, createHmac, randomInt, randomUUID } = require('node:crypto');
const notifications = require('../events/notificationProducer');
const config = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { OTP_EMAIL, encryptOtp, notificationEvent } = require('../../shared/notifications');

const OTP_TTL_SECONDS = 300;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_ATTEMPTS = 5;

// Reserve the code and cooldown together, including across service instances.
const ISSUE_OTP = `
  if redis.call('EXISTS', KEYS[2]) == 1 then
    return math.max(1, redis.call('TTL', KEYS[2]))
  end
  redis.call('HSET', KEYS[1], 'digest', ARGV[1], 'id', ARGV[2], 'attempts', 0)
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[4])
  return 0
`;

// Matching and consuming the code must be one atomic operation.
const VERIFY_OTP = `
  local digest = redis.call('HGET', KEYS[1], 'digest')
  if not digest then return 0 end
  if digest == ARGV[1] then
    redis.call('DEL', KEYS[1])
    return 1
  end
  local attempts = redis.call('HINCRBY', KEYS[1], 'attempts', 1)
  if attempts >= tonumber(ARGV[2]) then
    redis.call('DEL', KEYS[1])
  end
  return 0
`;

// A failed publication must not delete a newer code issued by another request.
const CANCEL_OTP = `
  if redis.call('HGET', KEYS[1], 'id') == ARGV[1] then
    redis.call('DEL', KEYS[1])
  end
  if redis.call('GET', KEYS[2]) == ARGV[1] then
    redis.call('DEL', KEYS[2])
  end
  return 1
`;

// Creates an error with an HTTP status, which the error handler sends to the client.
function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// Checks an email and makes it lowercase, so A@x.com and a@x.com are one account.
function normalizeEmail(email) {
  if (typeof email !== 'string') {
    throw requestError('A valid email address is required', 400);
  }

  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(normalized)) {
    throw requestError('A valid email address is required', 400);
  }

  return normalized;
}

// The Redis keys for one email's code and its cooldown. Signup and reset codes are kept apart.
function otpKeys(email, purpose = 'signup') {
  const emailHash = createHash('sha256').update(email).digest('hex');
  const namespace = purpose === 'reset' ? 'reset-otp' : 'signup-otp';
  const prefix = `userservice:${namespace}:{${emailHash}}`;
  return [`${prefix}:code`, `${prefix}:cooldown`];
}

// Hashes a code before it is stored.
function otpDigest(email, otp) {
  if (!config.otpSecret || config.otpSecret.length < 32) {
    throw requestError('OTP_SECRET must be configured with at least 32 characters', 503);
  }

  // The server secret protects short numeric codes from offline guessing in Redis.
  return createHmac('sha256', config.otpSecret).update(`${email}\0${otp}`).digest('hex');
}

// Creates a code, stores its hash in Redis and sends the email through Kafka. With `deliver:
// false` it does everything except send, so the caller's reply looks the same.
async function sendOtp(email, { purpose = 'signup', deliver = true } = {}) {
  const recipient = normalizeEmail(email);

  const otp = randomInt(0, 1000000).toString().padStart(6, '0');
  const digest = otpDigest(recipient, otp);
  const id = randomUUID();

  const event = notificationEvent(
    OTP_EMAIL,
    {
      email: recipient,
      purpose,
      otp: encryptOtp(otp, config.notificationEncryptionKey, id),
      expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString(),
    },
    id,
  );

  const keys = otpKeys(recipient, purpose);

  await connectRedis();

  const retryAfter = Number(
    await redisClient.eval(ISSUE_OTP, {
      keys,
      arguments: [digest, id, String(OTP_TTL_SECONDS), String(RESEND_COOLDOWN_SECONDS)],
    }),
  );

  if (retryAfter > 0) {
    const error = requestError('Please wait before requesting another verification code', 429);
    error.retryAfter = retryAfter;
    throw error;
  }

  if (purpose === 'reset') {
    // Do not wait or report failure: either would reveal that the account exists.
    if (deliver) {
      notifications.publishNotification(event).catch(() => {
        logger.error('Unable to queue password reset email');
      });
    }

    return { expiresIn: OTP_TTL_SECONDS };
  }

  try {
    await notifications.publishNotification(event);
  } catch {
    try {
      await redisClient.eval(CANCEL_OTP, { keys, arguments: [id] });
    } catch {
      logger.error('Unable to clear signup OTP after Kafka publication failure');
    }

    // Transport errors may contain credentials or payloads; never log them here.
    throw requestError('Unable to queue verification email. Please try again', 503);
  }

  // Never return the OTP to the caller or include it in application logs.
  return { expiresIn: OTP_TTL_SECONDS };
}

// Checks a code. The Redis script does this in one step, so a code works once and guesses are
// limited.
async function verifyOtp(email, otp, { purpose = 'signup' } = {}) {
  const recipient = normalizeEmail(email);
  if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
    return false;
  }

  const digest = otpDigest(recipient, otp);
  await connectRedis();

  const verified = await redisClient.eval(VERIFY_OTP, {
    keys: [otpKeys(recipient, purpose)[0]],
    arguments: [digest, String(MAX_ATTEMPTS)],
  });

  return Number(verified) === 1;
}

module.exports = { sendOtp, verifyOtp, normalizeEmail };
