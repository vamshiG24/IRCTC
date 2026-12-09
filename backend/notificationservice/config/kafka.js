const { Kafka, logLevel } = require('kafkajs');
const config = require('./index');

module.exports = new Kafka({
  clientId: config.kafkaClientId,
  brokers: config.kafkaBrokers,
  connectionTimeout: 5000,
  requestTimeout: 10000,
  retry: { initialRetryTime: 300, retries: 5 },
  logLevel: logLevel.NOTHING,
});
