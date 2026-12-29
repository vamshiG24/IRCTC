const { createHash, randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { redisClient, connectRedis } = require('../config/redis');

const ACCESS_TOKEN_SECONDS = 15 * 60;
const REFRESH_TOKEN_SECONDS = 7 * 24 * 60 * 60;
const ISSUER = 'irctc-userservice';
const AUDIENCE = 'irctc-api';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const ROTATE_REFRESH = `
  local value = redis.call('GET', KEYS[1])
  if not value then return 0 end
  local session = cjson.decode(value)
  if session.userId ~= ARGV[1] then return 0 end
  if session.refreshHash ~= ARGV[2] then
    redis.call('DEL', KEYS[1])
    return -1
  end
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
  return 1
`;

// Creates a 401 error.
function authError(message, statusCode = 401) {
  return Object.assign(new Error(message), { statusCode });
}

// Stops if the token secrets are missing or too weak.
function validateSecrets() {
  if (
    !config.accessTokenSecret ||
    config.accessTokenSecret.length < 32 ||
    !config.refreshTokenSecret ||
    config.refreshTokenSecret.length < 32 ||
    config.accessTokenSecret === config.refreshTokenSecret
  ) {
    throw authError(
      'Configure separate access and refresh token secrets of at least 32 characters',
      503,
    );
  }
}

// The Redis key of one session.
function sessionKey(sessionId) {
  return `userservice:session:${sessionId}`;
}

// The Redis key of the list of a user's sessions.
function userSessionsKey(userId) {
  return `userservice:user-sessions:${userId}`;
}

// Redis stores only this hash, so a leaked Redis copy contains no usable tokens.
function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Creates two signed tokens: a short-lived one for requests and a long-lived one that gets new
// tokens.
function issueTokens(userId, sessionId) {
  validateSecrets();
  const common = { algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, subject: userId };
  return {
    accessToken: jwt.sign({ sid: sessionId, tokenType: 'access' }, config.accessTokenSecret, {
      ...common,
      expiresIn: ACCESS_TOKEN_SECONDS,
      jwtid: randomUUID(),
    }),
    refreshToken: jwt.sign({ sid: sessionId, tokenType: 'refresh' }, config.refreshTokenSecret, {
      ...common,
      expiresIn: REFRESH_TOKEN_SECONDS,
      jwtid: randomUUID(),
    }),
  };
}

// Checks the signature, expiry and contents of a refresh token.
function verifyRefreshToken(token) {
  validateSecrets();
  if (typeof token !== 'string' || !token || token.length > 4096) {
    throw authError('Missing or invalid refresh token');
  }

  try {
    const claims = jwt.verify(token, config.refreshTokenSecret, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: AUDIENCE,
    });

    if (
      !claims ||
      typeof claims !== 'object' ||
      claims.tokenType !== 'refresh' ||
      !UUID.test(claims.sub) ||
      !UUID.test(claims.sid) ||
      !UUID.test(claims.jti) ||
      !Number.isInteger(claims.exp)
    ) {
      throw new Error('Invalid token claims');
    }

    return claims;
  } catch {
    throw authError('Invalid or expired refresh token');
  }
}

// Starts a session at login.
async function createSession(userId) {
  const sessionId = randomUUID();
  const tokens = issueTokens(userId, sessionId);
  await connectRedis();
  await redisClient
    .multi()
    .set(
      sessionKey(sessionId),
      JSON.stringify({
        userId,
        refreshHash: tokenHash(tokens.refreshToken),
      }),
      { EX: REFRESH_TOKEN_SECONDS },
    )
    .sAdd(userSessionsKey(userId), sessionId)
    .expire(userSessionsKey(userId), REFRESH_TOKEN_SECONDS)
    .exec();
  return tokens;
}

// Replaces the refresh token. The Redis script compares and swaps in one step, so two requests
// cannot both use the same token.
async function rotateSession(refreshToken) {
  const claims = verifyRefreshToken(refreshToken);
  const tokens = issueTokens(claims.sub, claims.sid);
  await connectRedis();

  const result = await redisClient.eval(ROTATE_REFRESH, {
    keys: [sessionKey(claims.sid)],
    arguments: [
      claims.sub,
      tokenHash(refreshToken),
      JSON.stringify({ userId: claims.sub, refreshHash: tokenHash(tokens.refreshToken) }),
      String(REFRESH_TOKEN_SECONDS),
    ],
  });

  if (Number(result) !== 1) throw authError('Invalid or expired refresh token');
  await redisClient
    .multi()
    .sAdd(userSessionsKey(claims.sub), claims.sid)
    .expire(userSessionsKey(claims.sub), REFRESH_TOKEN_SECONDS)
    .exec();
  return tokens;
}

// Ends one session.
async function revokeSession(sessionId, userId) {
  await connectRedis();
  let ownerId = userId;
  if (!ownerId) {
    try {
      const stored = await redisClient.get(sessionKey(sessionId));
      if (stored) ownerId = JSON.parse(stored)?.userId;
    } catch {
      /* Best-effort index cleanup. */
    }
  }

  await redisClient.del(sessionKey(sessionId));
  if (ownerId) {
    await redisClient.sRem(userSessionsKey(ownerId), sessionId);
  }
}

// Ends all of a user's sessions, except one if given. Returns how many ended.
async function revokeAllUserSessions(userId, { exceptSessionId } = {}) {
  await connectRedis();
  const setKey = userSessionsKey(userId);
  const sessionIds = await redisClient.sMembers(setKey);
  let revokedCount = 0;
  for (const sessionId of sessionIds) {
    if (exceptSessionId && sessionId === exceptSessionId) continue;
    const deleted = await redisClient.del(sessionKey(sessionId));
    revokedCount += Number(deleted);
    await redisClient.sRem(setKey, sessionId);
  }

  if (!exceptSessionId) {
    await redisClient.del(setKey);
  } else {
    const remaining = await redisClient.sCard(setKey);
    if (remaining === 0) await redisClient.del(setKey);
  }

  return revokedCount;
}

// Lists active sessions, current one first, and removes expired ones from the list.
async function listUserSessions(userId, currentSessionId) {
  await connectRedis();
  const setKey = userSessionsKey(userId);
  const sessionIds = await redisClient.sMembers(setKey);
  const active = [];
  const stale = [];
  for (const sessionId of sessionIds) {
    const ttl = await redisClient.ttl(sessionKey(sessionId));
    if (ttl > 0) {
      active.push({
        id: sessionId,
        isCurrent: sessionId === currentSessionId,
        expiresInSeconds: ttl,
      });
    } else {
      stale.push(sessionId);
    }
  }

  if (stale.length) await redisClient.sRem(setKey, stale);
  return active.sort(
    (a, b) => Number(b.isCurrent) - Number(a.isCurrent) || b.expiresInSeconds - a.expiresInSeconds,
  );
}

module.exports = {
  ACCESS_TOKEN_SECONDS,
  REFRESH_TOKEN_SECONDS,
  createSession,
  rotateSession,
  verifyRefreshToken,
  revokeSession,
  revokeAllUserSessions,
  listUserSessions,
};
