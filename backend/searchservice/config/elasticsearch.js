const { Client } = require('@elastic/elasticsearch');
const config = require('./index');

const elastic = new Client({
  node: config.elasticsearchUrl,
  requestTimeout: 10000,
  maxRetries: 0,
  ...(config.elasticsearchApiKey ? { auth: { apiKey: config.elasticsearchApiKey } } : {}),
});

module.exports = { elastic };
