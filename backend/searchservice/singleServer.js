const config = require('./config');
const logger = require('./config/logger');
const { pool } = require('./config/database');
const { elastic } = require('./config/elasticsearch');
const kafka = require('./config/kafka');
const { createRuntime } = require('./services/runtime');
const { createApp } = require('./app');
const runtime = createRuntime({ pool, elastic, kafka, config, logger });
let server;
let stopping = false;

// Stops new requests first, then background work, then connections. A timer forces the exit if
// something hangs.
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => process.exit(1), 45000);
  timer.unref();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await runtime.stop();
  await elastic.close();
  await pool.end();
  clearTimeout(timer);
}

// Starts the background work, then the web server, in one process.
async function start() {
  await runtime.start();
  server = createApp({ config, runtime, logger }).listen(config.port);
  server.on('listening', () => logger.info('Search service running', { port: config.port }));
  server.on('error', fail);
}

// Logs a startup or shutdown failure and exits, so Docker can restart the service.
function fail() {
  logger.error('Search service startup or shutdown failed');
  shutdown().finally(() => process.exit(1));
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown().catch(fail));
start().catch(fail);
