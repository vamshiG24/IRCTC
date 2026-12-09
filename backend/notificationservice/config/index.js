const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const port = Number(process.env.PORT || 3002);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

module.exports = {
  port,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(',').map((broker) => broker.trim()).filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'notificationservice',
  kafkaGroupId: process.env.KAFKA_GROUP_ID || 'irctc-email-notifications-v1',
  notificationTopic: process.env.KAFKA_NOTIFICATION_TOPIC || 'irctc.notifications.v1',
  dlqTopic: process.env.KAFKA_DLQ_TOPIC || 'irctc.notifications.dlq.v1',
  redisUrl: process.env.REDIS_URL,
  notificationEncryptionKey: process.env.NOTIFICATION_ENCRYPTION_KEY,
  gmailUser: process.env.GMAIL_USER,
  gmailAppPassword: process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, ''),
  emailFromName: process.env.EMAIL_FROM_NAME || 'IRCTC Demo',
};
