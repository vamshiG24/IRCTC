const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const port = Number(process.env.PORT || 3003);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Invalid admin service port');
}

module.exports = {
  port,
  logLevel: process.env.LOG_LEVEL || 'info',
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  catalogSyncSecret: process.env.CATALOG_SYNC_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'adminservice',
  catalogTopic: process.env.KAFKA_CATALOG_TOPIC || 'irctc.catalog.v1',
  databaseUrl: withServiceHost(
    process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
};
