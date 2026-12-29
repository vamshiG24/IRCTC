const { rateLimit } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');

// Limits how many requests one address may send. The counters live in Redis, so all gateway
// processes share them.
module.exports = ({ redisClient, prefix, windowMs, limit }) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: false,
    message: { error: { message: 'Too many requests. Please try again later' } },
    // Counts live in Redis, so every gateway process shares one limit.
    store: new RedisStore({ prefix, sendCommand: (...args) => redisClient.sendCommand(args) }),
  });
