const { rateLimit } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');

module.exports = ({ redisClient, prefix, windowMs, limit }) => rateLimit({
  windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false,
  passOnStoreError: false,
  message: { error: { message: 'Too many requests. Please try again later' } },
  store: new RedisStore({ prefix, sendCommand: (...args) => redisClient.sendCommand(args) }),
});
