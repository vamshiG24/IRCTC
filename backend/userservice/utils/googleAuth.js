const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const config = require('../config');
const googleClient = require('../config/google');
const { redisClient, connectRedis } = require('../config/redis');
const { normalizeEmail } = require('./email');

const CHALLENGE_SECONDS = 300;
const COOKIE_NAME = 'googleAuthChallenge';

const CONSUME_CHALLENGE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('DEL', KEYS[1])
  return 1
`;

// Creates an error with an HTTP status, which the error handler sends to the client.
function googleError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// Returns the Google client ID, or reports that Google sign-in is not set up.
function configuredClientId() {
  if (!config.googleClientId || !config.googleClientId.endsWith('.apps.googleusercontent.com')) {
    throw googleError('Configure GOOGLE_CLIENT_ID before using Google sign-in', 503);
  }

  return config.googleClientId;
}

// Safe settings for the short-lived sign-in cookie.
function cookieOptions() {
  return {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'lax',
    path: '/api/v1/auth/google',
  };
}

// The Redis key of one sign-in attempt.
function challengeKey(id) {
  return `userservice:google-challenge:${id}`;
}

// Checks the format before the value is used in a Redis key.
function validChallengeId(id) {
  return typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
}

// Removes the sign-in cookie.
function clearGoogleChallenge(res) {
  res.clearCookie(COOKIE_NAME, cookieOptions());
}

// Creates a one-time value (nonce). Google puts it inside its token, which proves the token was
// made for this browser and this attempt.
async function issueGoogleChallenge(req, res) {
  const clientId = configuredClientId();
  await connectRedis();
  const previous = req.cookies?.[COOKIE_NAME];
  if (validChallengeId(previous)) await redisClient.del(challengeKey(previous));
  const id = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const record = { nonceHash: createHash('sha256').update(nonce).digest('hex') };
  await redisClient.set(challengeKey(id), JSON.stringify(record), { EX: CHALLENGE_SECONDS });
  res.set('Cache-Control', 'no-store');
  res.cookie(COOKIE_NAME, id, { ...cookieOptions(), maxAge: CHALLENGE_SECONDS * 1000 });
  return { clientId, nonce, expiresIn: CHALLENGE_SECONDS };
}

// Checks the token with Google's library, then checks the nonce.
async function verifyGoogleCredential(req) {
  const clientId = configuredClientId();
  const { credential } = req.body || {};
  if (typeof credential !== 'string' || !credential || credential.length > 16384) {
    throw googleError('A Google ID token credential is required', 400);
  }

  const id = req.cookies?.[COOKIE_NAME];
  if (!validChallengeId(id)) {
    throw googleError('Google sign-in challenge is missing or expired', 401);
  }

  await connectRedis();
  const stored = await redisClient.get(challengeKey(id));
  if (!stored) throw googleError('Google sign-in challenge is missing or expired', 401);
  const challenge = JSON.parse(stored);

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: clientId });
    payload = ticket.getPayload();
  } catch (error) {
    const unavailable = ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(
      error.code,
    );

    throw googleError(
      unavailable
        ? 'Google sign-in is temporarily unavailable'
        : 'Invalid or expired Google credential',
      unavailable ? 503 : 401,
    );
  }

  if (
    !payload ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.sub.length > 255 ||
    payload.email_verified !== true ||
    typeof payload.nonce !== 'string' ||
    payload.nonce.length > 256
  ) {
    throw googleError('Google identity or verified email is missing', 401);
  }

  const actual = createHash('sha256').update(payload.nonce).digest();
  const expected = Buffer.from(challenge.nonceHash, 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) {
    throw googleError('Google sign-in nonce does not match', 401);
  }

  const email = normalizeEmail(payload.email);
  return {
    id,
    stored,
    profile: {
      googleId: payload.sub,
      email,
      firstName: payload.given_name,
      lastName: payload.family_name,
      authoritativeEmail:
        email.endsWith('@gmail.com') || (typeof payload.hd === 'string' && Boolean(payload.hd)),
    },
  };
}

// Uses up the attempt, so the same Google token cannot be sent again.
async function consumeGoogleChallenge(challenge, res) {
  const consumed = await redisClient.eval(CONSUME_CHALLENGE, {
    keys: [challengeKey(challenge.id)],
    arguments: [challenge.stored],
  });

  clearGoogleChallenge(res);
  if (Number(consumed) !== 1) {
    throw googleError('Google sign-in challenge was already used or expired', 401);
  }
}

module.exports = {
  issueGoogleChallenge,
  verifyGoogleCredential,
  consumeGoogleChallenge,
  clearGoogleChallenge,
};
