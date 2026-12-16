const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');

const PROFILE_CACHE_TTL_SECONDS = 12 * 60 * 60;
const publicUserFields = {
  role: true, id: true, firstName: true, lastName: true, email: true,
  isEmailVerified: true, createdAt: true, updatedAt: true,
};

function profileKey(userId) {
  return `userservice:profile:${userId}`;
}

function publicProfile(user) {
  // Always use an allowlist, even when a caller also fetched passwordHash.
  return Object.fromEntries(Object.keys(publicUserFields).map((field) => [field, user[field]]));
}

function validProfile(user, userId) {
  return user && user.id === userId && ['USER', 'ADMIN'].includes(user.role) &&
    typeof user.firstName === 'string' && user.firstName.trim().length > 0 && user.firstName.length <= 100 &&
    typeof user.lastName === 'string' && user.lastName.trim().length > 0 && user.lastName.length <= 100 &&
    typeof user.email === 'string' && user.email.length <= 254 &&
    /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(user.email) &&
    user.isEmailVerified === true &&
    typeof user.createdAt === 'string' && Number.isFinite(Date.parse(user.createdAt)) &&
    typeof user.updatedAt === 'string' && Number.isFinite(Date.parse(user.updatedAt));
}

async function invalidateUserProfile(userId) {
  try {
    await connectRedis();
    await redisClient.del(profileKey(userId));
  } catch { logger.warn('Unable to invalidate user profile cache'); }
}

async function cacheUserProfile(user) {
  try {
    const serialized = JSON.stringify(publicProfile(user));
    if (!validProfile(JSON.parse(serialized), user.id)) return;
    await connectRedis();
    await redisClient.set(profileKey(user.id), serialized, { EX: PROFILE_CACHE_TTL_SECONDS });
  } catch { logger.warn('Unable to populate user profile cache'); }
}

async function getUserProfile(userId) {
  try {
    await connectRedis();
    const stored = await redisClient.get(profileKey(userId));
    if (stored) {
      let cached;
      try { cached = JSON.parse(stored); } catch { /* Reload malformed entries from PostgreSQL. */ }
      if (validProfile(cached, userId)) return publicProfile(cached);
      await invalidateUserProfile(userId);
    }
  } catch { logger.warn('Unable to read user profile cache; loading from database'); }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: publicUserFields });
  if (user?.isEmailVerified) await cacheUserProfile(user);
  return user;
}

module.exports = { publicUserFields, PROFILE_CACHE_TTL_SECONDS, cacheUserProfile, getUserProfile, invalidateUserProfile };
