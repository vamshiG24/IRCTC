const path = require('path');
const dotenv = require('dotenv');
const { withServiceHost } = require('../../shared/serviceUrls');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const port = Number(process.env.PORT || 3001);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

module.exports = {
  port,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  redisUrl: withServiceHost(
    process.env.REDIS_URL,
    process.env.REDIS_HOST,
    process.env.REDIS_INTERNAL_PORT,
  ),
  databaseUrl: withServiceHost(
    process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092')
    .split(',')
    .map((broker) => broker.trim())
    .filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'userservice',
  notificationTopic: process.env.KAFKA_NOTIFICATION_TOPIC || 'irctc.notifications.v1',
  notificationEncryptionKey: process.env.NOTIFICATION_ENCRYPTION_KEY,
  otpSecret: process.env.OTP_SECRET,
  accessTokenSecret: process.env.ACCESS_TOKEN_SECRET,
  refreshTokenSecret: process.env.REFRESH_TOKEN_SECRET,
  frontendOrigin: process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
  apiOrigin: process.env.API_ORIGIN || `http://localhost:${port}`,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  adminSignupInviteCode: process.env.ADMIN_SIGNUP_INVITE_CODE,
  gatewayOrigin: process.env.GATEWAY_ORIGIN || 'http://localhost:3000',
  bookingServiceUrl: process.env.BOOKING_SERVICE_URL || 'http://localhost:3006',
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  requireGateway:
    process.env.REQUIRE_GATEWAY === 'true' ||
    (process.env.NODE_ENV === 'production' && process.env.REQUIRE_GATEWAY !== 'false'),
};
