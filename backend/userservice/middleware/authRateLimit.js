const { rateLimit } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { redisClient, connectRedis } = require('../config/redis');

function createAuthRateLimiter(scope, limit) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { message: 'Too many authentication requests. Please try again later' } },
    store: new RedisStore({
      prefix: `userservice:rate-limit:${scope}:`,
      sendCommand: async (...args) => {
        await connectRedis();
        return redisClient.sendCommand(args);
      },
    }),
  });
}

module.exports = createAuthRateLimiter;
