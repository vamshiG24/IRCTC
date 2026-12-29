const config = require('./config');
const logger = require('./config/logger');
const prisma = require('./config/prisma');
const kafka = require('./config/kafka');
const { createRuntime } = require('./services/runtime');
const { createApp } = require('./app');
const runtime = createRuntime({ prisma, kafka, config, logger });
let server;
let stopping = false;

// Stops new requests first, then background work, then connections. A timer forces the exit if
// something hangs.
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => process.exit(1), 55000);
  timer.unref();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await runtime.stop();
  await prisma.$disconnect();
  clearTimeout(timer);
}

// Logs a startup or shutdown failure and exits, so Docker can restart the service.
function fail() {
  logger.error('Inventory service startup or shutdown failed');
  shutdown().finally(() => process.exit(1));
}

// Starts the background work, then the web server.
async function start() {
  await runtime.start();
  server = createApp({ config, runtime, logger, prisma }).listen(config.port);
  server.on('listening', () => logger.info('Inventory service running', { port: config.port }));
  server.on('error', fail);
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown().catch(fail));
start().catch(fail);
