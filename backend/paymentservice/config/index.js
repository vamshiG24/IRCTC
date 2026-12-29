const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const mode = process.env.PAYMENT_MODE || 'MOCK';
if (!['MOCK', 'RAZORPAY_TEST'].includes(mode)) {
  throw new Error('Only mock/test payments are supported');
}

if (mode === 'MOCK' && process.env.NODE_ENV === 'production') {
  throw new Error('Mock payments disabled in production');
}

if (
  mode === 'RAZORPAY_TEST' &&
  (!/^rzp_test_/.test(process.env.RAZORPAY_KEY_ID || '') ||
    !process.env.RAZORPAY_KEY_SECRET ||
    !process.env.RAZORPAY_WEBHOOK_SECRET)
) {
  throw new Error('Configure Razorpay Test Mode keys');
}

module.exports = {
  port: Number(process.env.PORT || 3007),
  logLevel: process.env.LOG_LEVEL || 'info',
  mode,
  databaseUrl: withServiceHost(
    process.env.PAYMENT_DATABASE_URL || process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  paymentEventSecret: process.env.PAYMENT_EVENT_SECRET,
  keyId: process.env.RAZORPAY_KEY_ID,
  keySecret: process.env.RAZORPAY_KEY_SECRET,
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  kafkaClientId: 'paymentservice',
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
  commandTopic: process.env.KAFKA_PAYMENT_COMMAND_TOPIC || 'irctc.payments.commands.v1',
  eventTopic: process.env.KAFKA_PAYMENT_EVENT_TOPIC || 'irctc.payments.events.v1',
  dlqTopic: process.env.KAFKA_PAYMENT_DLQ_TOPIC || 'irctc.payments.dlq.v1',
  groupId: process.env.KAFKA_PAYMENT_GROUP_ID || 'irctc-payments-v1',
};
