const express = require('express');
const helmet = require('helmet');
const config = require('./config');
const logger = require('./config/logger');
const kafka = require('./config/kafka');
const mailer = require('./config/mailer');
const { redisClient, connectRedis } = require('./config/redis');
const { encryptionKey } = require('../shared/notifications');
const { createEmailHandler } = require('./services/email');
const { createNotificationConsumer } = require('./consumers/notifications');

const handleEmail = createEmailHandler({ redisClient, mailer, config, logger });
const notifications = createNotificationConsumer({ kafka, config, handleEmail, logger });
const app = express();
app.use(helmet());
app.get('/health', (req, res) => res.json({ status: 'ok', service: 'notificationservice' }));
app.get('/ready', (req, res) => {
  const ready = redisClient.isReady && notifications.state.ready;
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable', service: 'notificationservice' });
});
let server;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (server) server.close();
  await notifications.stop();
  mailer.close();
  if (redisClient.isOpen) await redisClient.close();
}

async function start() {
  encryptionKey(config.notificationEncryptionKey);
  if (!config.gmailUser || !config.gmailAppPassword) throw new Error('Set Gmail SMTP settings in notificationservice/.env');
  await connectRedis();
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
