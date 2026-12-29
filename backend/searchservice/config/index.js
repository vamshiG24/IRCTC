const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

// Reads a whole number from the settings and stops at startup if it is wrong.
function number(name, fallback, max = 2147483647) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + name);
  return value;
}

// Reads a service address and rejects anything other than a plain http(s) origin.
function origin(name, fallback) {
  const url = new URL(process.env[name] || fallback);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid ' + name);
  }

  return url.origin;
}

const indexPrefix = process.env.ELASTICSEARCH_INDEX_PREFIX || 'irctc-search-v1';
if (!/^[a-z][a-z0-9-]{0,79}$/.test(indexPrefix)) {
  throw new Error('Invalid Elasticsearch index prefix');
}

module.exports = {
  port: number('PORT', 3004, 65535),
  logLevel: process.env.LOG_LEVEL || 'info',
  databaseUrl: withServiceHost(
    process.env.SEARCH_DATABASE_URL || process.env.DATABASE_URL,
    process.env.DATABASE_HOST,
    process.env.DATABASE_INTERNAL_PORT,
  ),
  elasticsearchUrl: origin('ELASTICSEARCH_URL', 'http://localhost:9200'),
  indexPrefix,
  elasticsearchApiKey: process.env.ELASTICSEARCH_API_KEY,
  adminServiceUrl: origin('ADMIN_SERVICE_URL', 'http://localhost:3003'),
  catalogSyncSecret: process.env.CATALOG_SYNC_SECRET,
  inventoryServiceUrl: origin('INVENTORY_SERVICE_URL', 'http://localhost:3005'),
  inventorySyncSecret: process.env.INVENTORY_SYNC_SECRET,
  inventoryTopic: process.env.KAFKA_INVENTORY_TOPIC || 'irctc.inventory.v1',
  inventoryGroupId: process.env.KAFKA_INVENTORY_GROUP_ID || 'irctc-search-inventory-v1',
  inventoryDlqTopic: process.env.KAFKA_INVENTORY_DLQ_TOPIC || 'irctc.search.inventory.dlq.v1',
  inventoryMaxAgeSeconds: number('INVENTORY_CACHE_MAX_AGE_SECONDS', 900, 86400),
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  gatewayTrustedProxy: process.env.GATEWAY_TRUSTED_PROXY || 'loopback',
  kafkaBrokers: (process.env.KAFKA_BROKERS || 'localhost:9092')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || 'searchservice',
  kafkaGroupId: process.env.KAFKA_GROUP_ID || 'irctc-search-catalog-v1',
  catalogTopic: process.env.KAFKA_CATALOG_TOPIC || 'irctc.catalog.v1',
  dlqTopic: process.env.KAFKA_DLQ_TOPIC || 'irctc.search.dlq.v1',
};
