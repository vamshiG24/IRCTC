const { createClient } = require('redis');
const config = require('./index');
const logger = require('./logger');

if (!config.redisUrl) {
  throw new Error('Set REDIS_URL in the environment or userservice/.env');
}

const redisClient = createClient({
  url: config.redisUrl,
  socket: {
    connectTimeout: 5000,
    reconnectStrategy: false,
  },
});

redisClient.on('ready', () => {
  logger.info('Redis connection successful');
});

redisClient.on('error', (error) => {
  logger.error('Redis connection error', { error: error.message });
});

let connectionPromise;

// Connects once. Calls made at the same time share one attempt.
async function connectRedis() {
  if (redisClient.isReady) {
    return redisClient;
  }

  if (!connectionPromise) {
    connectionPromise = redisClient
      .connect()
      .then(() => redisClient)
      .finally(() => {
        connectionPromise = undefined;
      });
  }

  return connectionPromise;
}

module.exports = { redisClient, connectRedis };
