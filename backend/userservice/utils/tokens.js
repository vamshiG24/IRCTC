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

function authError(message, statusCode = 401) {
  return Object.assign(new Error(message), { statusCode });
}

function validateSecrets() {
  if (!config.accessTokenSecret || config.accessTokenSecret.length < 32 ||
      !config.refreshTokenSecret || config.refreshTokenSecret.length < 32 ||
      config.accessTokenSecret === config.refreshTokenSecret) {
    throw authError('Configure separate access and refresh token secrets of at least 32 characters', 503);
  }
}

function sessionKey(sessionId) {
  return `userservice:session:${sessionId}`;
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function issueTokens(userId, sessionId) {
  validateSecrets();
  const common = { algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, subject: userId };
  return {
    accessToken: jwt.sign({ sid: sessionId, tokenType: 'access' }, config.accessTokenSecret, {
      ...common, expiresIn: ACCESS_TOKEN_SECONDS, jwtid: randomUUID(),
    }),
    refreshToken: jwt.sign({ sid: sessionId, tokenType: 'refresh' }, config.refreshTokenSecret, {
      ...common, expiresIn: REFRESH_TOKEN_SECONDS, jwtid: randomUUID(),
    }),
  };
}

function verifyToken(token, type) {
  validateSecrets();
  if (typeof token !== 'string' || !token || token.length > 4096) {
    throw authError(`Missing or invalid ${type} token`);
  }
  try {
    const secret = type === 'access' ? config.accessTokenSecret : config.refreshTokenSecret;
    const claims = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
    if (typeof claims !== 'object' || claims.tokenType !== type ||
        !UUID.test(claims.sub) || !UUID.test(claims.sid) || !UUID.test(claims.jti) ||
        !Number.isInteger(claims.exp)) {
      throw new Error('Invalid token claims');
    }
    return claims;
  } catch {
    throw authError(`Invalid or expired ${type} token`);
  }
}

async function createSession(userId) {
  const sessionId = randomUUID();
  const tokens = issueTokens(userId, sessionId);
  await connectRedis();
  await redisClient.set(sessionKey(sessionId), JSON.stringify({
    userId, refreshHash: tokenHash(tokens.refreshToken),
  }), { EX: REFRESH_TOKEN_SECONDS });
  return tokens;
}

async function rotateSession(refreshToken) {
  const claims = verifyToken(refreshToken, 'refresh');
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
  return tokens;
}

async function assertActiveSession(claims) {
  await connectRedis();
  const stored = await redisClient.get(sessionKey(claims.sid));
  if (!stored || JSON.parse(stored).userId !== claims.sub) {
    throw authError('Session expired or revoked. Please log in again');
  }
}

async function revokeSession(sessionId) {
  await connectRedis();
  await redisClient.del(sessionKey(sessionId));
}

module.exports = {
  ACCESS_TOKEN_SECONDS, REFRESH_TOKEN_SECONDS,
  createSession, rotateSession, verifyToken, assertActiveSession, revokeSession,
};
