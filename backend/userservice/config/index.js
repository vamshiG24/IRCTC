const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const port = Number(process.env.PORT || 3001);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

module.exports = {
  port,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  redisUrl: process.env.REDIS_URL,
  databaseUrl: process.env.DATABASE_URL,
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(',').map((broker) => broker.trim()).filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'userservice',
  notificationTopic: process.env.KAFKA_NOTIFICATION_TOPIC || 'irctc.notifications.v1',
  notificationEncryptionKey: process.env.NOTIFICATION_ENCRYPTION_KEY,
  otpSecret: process.env.OTP_SECRET,
  accessTokenSecret: process.env.ACCESS_TOKEN_SECRET,
  refreshTokenSecret: process.env.REFRESH_TOKEN_SECRET,
  frontendOrigin: process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
  apiOrigin: process.env.API_ORIGIN || `http://localhost:${port}`,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
};

