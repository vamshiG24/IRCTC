const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

// Reads a whole number from the settings and stops at startup if it is wrong.
function number(key, fallback, max) {
  const n = Number(process.env[key] || fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + key);
  return n;
}

const url = new URL(process.env.INVENTORY_SERVICE_URL || 'http://localhost:3005');
if (
  !['http:', 'https:'].includes(url.protocol) ||
  url.username ||
  url.password ||
  url.pathname !== '/' ||
  url.search ||
  url.hash
) {
  throw new Error('Invalid inventory URL');
}

module.exports = {
  port: number('PORT', 3006, 65535),
  logLevel: process.env.LOG_LEVEL || 'info',
  databaseUrl: withServiceHost(
    process.env.BOOKING_DATABASE_URL || process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  inventoryServiceUrl: url.origin,
  bookingInventorySecret: process.env.BOOKING_INVENTORY_SECRET,
  paymentEventSecret: process.env.PAYMENT_EVENT_SECRET,
  holdSeconds: number('BOOKING_HOLD_SECONDS', 300, 600),
  userServiceUrl: process.env.USER_SERVICE_URL || 'http://localhost:3001',
  notificationTopic: process.env.KAFKA_NOTIFICATION_TOPIC || 'irctc.notifications.v1',
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092')
    .split(',')
    .map((value) => value.trim()),
  kafkaClientId: 'bookingservice',
  kafkaGroupId: process.env.KAFKA_BOOKING_GROUP_ID || 'irctc-booking-saga-v1',
  paymentCommandTopic: process.env.KAFKA_PAYMENT_COMMAND_TOPIC || 'irctc.payments.commands.v1',
  paymentEventTopic: process.env.KAFKA_PAYMENT_EVENT_TOPIC || 'irctc.payments.events.v1',
  inventoryTopic: process.env.KAFKA_INVENTORY_TOPIC || 'irctc.inventory.v1',
  dlqTopic: process.env.KAFKA_BOOKING_DLQ_TOPIC || 'irctc.booking.dlq.v1',
};
