const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

// Reads a whole number from the settings and stops at startup if it is wrong.
function number(name, fallback, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + name);
  return value;
}

// Reads a service address and rejects anything other than a plain http(s) origin.
function origin(value) {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid admin service URL');
  }

  return url.origin;
}

module.exports = {
  port: number('PORT', 3005, 65535),
  logLevel: process.env.LOG_LEVEL || 'info',
  databaseUrl: withServiceHost(
    process.env.INVENTORY_DATABASE_URL || process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  catalogSyncSecret: process.env.CATALOG_SYNC_SECRET,
  adminServiceUrl: origin(process.env.ADMIN_SERVICE_URL || 'http://localhost:3003'),
  inventorySyncSecret: process.env.INVENTORY_SYNC_SECRET,
  bookingInventorySecret: process.env.BOOKING_INVENTORY_SECRET,
  bookingHoldSeconds: number('BOOKING_HOLD_SECONDS', 300, 600),
  windowDays: number('INVENTORY_WINDOW_DAYS', 30, 90),
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'inventoryservice',
  kafkaGroupId: process.env.KAFKA_GROUP_ID || 'irctc-inventory-catalog-v1',
  catalogTopic: process.env.KAFKA_CATALOG_TOPIC || 'irctc.catalog.v1',
  inventoryTopic: process.env.KAFKA_INVENTORY_TOPIC || 'irctc.inventory.v1',
  dlqTopic: process.env.KAFKA_DLQ_TOPIC || 'irctc.inventory.dlq.v1',
};
