const express = require('express');
const helmet = require('helmet');
const config = require('./config');
const logger = require('./config/logger');
const kafka = require('./config/kafka');
const mailer = require('./config/mailer');
const { pool, checkDatabase } = require('./config/database');
const { createProcessedEventStore } = require('./services/processedEvents');
const { encryptionKey } = require('../shared/notifications');
const { createEmailHandler } = require('./services/email');
const { createNotificationConsumer } = require('./consumers/notifications');

const handleEmail = createEmailHandler({ eventStore: createProcessedEventStore(pool), mailer, config, logger });
const notifications = createNotificationConsumer({ kafka, config, handleEmail, logger });
const app = express();
app.use(helmet());
app.get('/health', (req, res) => res.json({ status: 'ok', service: 'notificationservice' }));
app.get('/ready', async (req, res) => {
  try {
    await checkDatabase();
    const ready = notifications.state.ready;
    return res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable', service: 'notificationservice' });
  } catch {
    return res.status(503).json({ status: 'unavailable', service: 'notificationservice' });
  }
});
let server;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (server) server.close();
  await notifications.stop();
  mailer.close();
  await pool.end();
}

async function start() {
  encryptionKey(config.notificationEncryptionKey);
  if (!config.gmailUser || !config.gmailAppPassword) throw new Error('Set Gmail SMTP settings in notificationservice/.env');
  await checkDatabase();
  logger.info('Notification database connection successful');
  await notifications.start();
  server = app.listen(config.port);
  server.on('listening', () => logger.info(`Notification service running at http://localhost:${config.port}`));
  server.on('error', fail);
}

function fail() {
  logger.error('Notification service failed to start or stop; check its configuration and dependencies');
  shutdown().finally(() => process.exit(1));
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { shutdown().catch(fail); });
start().catch(fail);
