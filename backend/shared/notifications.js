const {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  createHash,
} = require('node:crypto');

const OTP_EMAIL = 'signup.otp.requested';
const WELCOME_EMAIL = 'user.welcome.requested';
const BOOKING_CONFIRMED_EMAIL = 'booking.confirmed.requested';
const BOOKING_CANCELLED_EMAIL = 'booking.cancelled.requested';

// Checks the 256-bit encryption key from the settings and converts it to bytes.
function encryptionKey(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw Object.assign(new Error('NOTIFICATION_ENCRYPTION_KEY must contain 64 hex characters'), {
      statusCode: 503,
    });
  }

  return Buffer.from(value, 'hex');
}

// Encrypts a one-time code before it goes to Kafka, so nobody reading the topic can use it. Tying
// it to the event ID stops it from being copied into another event.
function encryptOtp(otp, key, eventId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(key), iv);
  cipher.setAAD(Buffer.from(eventId));
  const ciphertext = Buffer.concat([cipher.update(otp, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('hex'),
    ciphertext: ciphertext.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
  };
}

// Reverses encryptOtp. Fails if the code, the key or the event ID was changed.
function decryptOtp(payload, key, eventId) {
  if (
    !payload ||
    !/^[a-f0-9]{24}$/.test(payload.iv) ||
    !/^[a-f0-9]{12}$/.test(payload.ciphertext) ||
    !/^[a-f0-9]{32}$/.test(payload.tag)
  ) {
    throw new Error('Invalid encrypted OTP');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    encryptionKey(key),
    Buffer.from(payload.iv, 'hex'),
  );

  decipher.setAAD(Buffer.from(eventId));
  decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

// Builds the standard envelope for every "send an email" event.
function notificationEvent(type, data, id = randomUUID()) {
  return { id, version: 1, type, occurredAt: new Date().toISOString(), data };
}

// The Kafka message key. The email is hashed, so the address does not appear in the key.
function notificationKey(email) {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

module.exports = {
  OTP_EMAIL,
  WELCOME_EMAIL,
  BOOKING_CONFIRMED_EMAIL,
  BOOKING_CANCELLED_EMAIL,
  encryptionKey,
  encryptOtp,
  decryptOtp,
  notificationEvent,
  notificationKey,
};
