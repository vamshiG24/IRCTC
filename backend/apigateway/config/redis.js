const { createClient } = require('redis');
const config = require('./index');
const logger = require('./logger');

if (!config.redisUrl) throw new Error('Set REDIS_URL in apigateway/.env');

const redisClient = createClient({
  url: config.redisUrl,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 5000,
    // Waits longer after each failed attempt, up to three seconds.
    reconnectStrategy: (attempt) => Math.min(3000, 100 * 2 ** Math.min(attempt, 5)),
  },
});

redisClient.on('error', () => logger.error('Redis connection error'));
redisClient.on('ready', () => logger.info('Redis connection successful'));
let connecting;

// Connects once. Calls made at the same time share one attempt.
async function connectRedis() {
  if (redisClient.isReady) return redisClient;
  if (!connecting) {
    connecting = redisClient
      .connect()
      .then(() => redisClient)
      .finally(() => {
        connecting = undefined;
      });
  }

  return connecting;
}

module.exports = { redisClient, connectRedis };
