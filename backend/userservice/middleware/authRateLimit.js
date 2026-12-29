const { rateLimit } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { redisClient, connectRedis } = require('../config/redis');

// Limits login and signup attempts to slow down password guessing. The counters live in Redis, so
// all processes share them.
function createAuthRateLimiter(scope, limit) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { message: 'Too many authentication requests. Please try again later' } },
    store: new RedisStore({
      prefix: `userservice:rate-limit:${scope}:`,
      // Runs the limiter's commands on the shared Redis connection.
      sendCommand: async (...args) => {
        await connectRedis();
        return redisClient.sendCommand(args);
      },
    }),
  });
}

module.exports = createAuthRateLimiter;
