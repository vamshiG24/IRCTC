const config = require('./config');
require('../shared/clusterWorker').bindShutdown(() => shutdown());
const logger = require('./config/logger');
const { redisClient, connectRedis } = require('./config/redis');
const { createApp } = require('./app');

let app;
let server;
let stopping = false;

// Finishes open requests, then closes the connections. Exits by force after 20 seconds.
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => process.exit(1), 20000);
  timer.unref();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  app?.locals.userProxy.close();
  app?.locals.adminProxy.close();
  app?.locals.searchProxy.close();
  app?.locals.inventoryProxy.close();
  app?.locals.bookingProxy.close();
  app?.locals.paymentProxy.close();
  if (redisClient.isOpen) await redisClient.close();
  clearTimeout(timer);
}

// Connects to Redis, then starts the web server.
async function start() {
  await connectRedis();
  app = createApp({ config, redisClient, logger });
  server = app.listen(config.port);
  server.on('listening', () =>
    logger.info(`API gateway running at http://localhost:${config.port}`),
  );
  server.on('error', fail);
}

// Logs a startup or shutdown failure and exits, so Docker can restart the gateway.
function fail() {
  logger.error('API gateway startup or shutdown failed; check configuration and dependencies');
  shutdown().finally(() => process.exit(1));
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown().catch(fail);
  });
}

start().catch(fail);
