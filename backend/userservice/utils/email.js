const { createHash, createHmac, randomInt, randomUUID } = require('node:crypto');
const mailer = require('../config/mailer');
const config = require('../config');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');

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

// A failed delivery must not delete a newer code issued by another request.
const CANCEL_OTP = `
  if redis.call('HGET', KEYS[1], 'id') == ARGV[1] then
    redis.call('DEL', KEYS[1])
  end
  if redis.call('GET', KEYS[2]) == ARGV[1] then
    redis.call('DEL', KEYS[2])
  end
  return 1
`;

function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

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

function otpKeys(email) {
  const emailHash = createHash('sha256').update(email).digest('hex');
  const prefix = `userservice:signup-otp:{${emailHash}}`;
  return [`${prefix}:code`, `${prefix}:cooldown`];
}

function otpDigest(email, otp) {
  if (!config.otpSecret || config.otpSecret.length < 32) {
    throw requestError('OTP_SECRET must be configured with at least 32 characters', 503);
  }

  // The server secret protects short numeric codes from offline guessing in Redis.
  return createHmac('sha256', config.otpSecret)
    .update(`${email}\0${otp}`)
    .digest('hex');
}

async function sendOtp(email) {
  const recipient = normalizeEmail(email);

  if (!config.gmailUser || !config.gmailAppPassword) {
    throw requestError('GMAIL_USER and GMAIL_APP_PASSWORD must be configured', 503);
  }

  const otp = randomInt(0, 1000000).toString().padStart(6, '0');
  const digest = otpDigest(recipient, otp);
  const id = randomUUID();
  const keys = otpKeys(recipient);

  await connectRedis();
  const retryAfter = Number(await redisClient.eval(ISSUE_OTP, {
    keys,
    arguments: [digest, id, String(OTP_TTL_SECONDS), String(RESEND_COOLDOWN_SECONDS)],
  }));

  if (retryAfter > 0) {
    const error = requestError('Please wait before requesting another verification code', 429);
    error.retryAfter = retryAfter;
    throw error;
  }

  try {
    const delivery = await mailer.sendMail({
      to: recipient,
      from: { address: config.gmailUser, name: config.emailFromName },
      subject: 'Your IRCTC signup verification code',
      text: `Your IRCTC signup verification code is ${otp}. It expires in 5 minutes. If you did not request this code, you can ignore this email.`,
      html: `<p>Your IRCTC signup verification code is:</p><p><strong>${otp}</strong></p><p>This code expires in 5 minutes. If you did not request it, you can ignore this email.</p>`,
    });
    if (!delivery.accepted?.length) {
      throw new Error('Email provider did not accept the recipient');
    }
  } catch {
    try {
      await redisClient.eval(CANCEL_OTP, { keys, arguments: [id] });
    } catch {
      logger.error('Unable to clear signup OTP after email delivery failure');
    }
    // SMTP errors can contain message contents or credentials; do not log them.
    throw requestError('Unable to send verification email. Please try again', 502);
  }

  // Never return the OTP to the caller or include it in application logs.
  return { expiresIn: OTP_TTL_SECONDS };
}

async function verifyOtp(email, otp) {
  const recipient = normalizeEmail(email);
  if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
    return false;
  }

  const digest = otpDigest(recipient, otp);
  await connectRedis();
  const verified = await redisClient.eval(VERIFY_OTP, {
    keys: [otpKeys(recipient)[0]],
    arguments: [digest, String(MAX_ATTEMPTS)],
  });

  return Number(verified) === 1;
}

module.exports = { sendOtp, verifyOtp, normalizeEmail };
