const { Kafka, logLevel } = require('kafkajs');
const config = require('./index');
const logger = require('./logger');

const kafka = new Kafka({
  clientId: config.kafkaClientId,
  brokers: config.kafkaBrokers,
  connectionTimeout: 5000,
  requestTimeout: 10000,
  retry: { initialRetryTime: 300, retries: 3 },
  logLevel: logLevel.NOTHING,
});
const producer = kafka.producer({
  allowAutoTopicCreation: false,
  idempotent: true,
  maxInFlightRequests: 1,
});

let connecting;
let connected = false;

// Connects once. Calls made at the same time share one attempt.
async function connectKafka() {
  if (connected) return producer;
  if (!connecting) {
    connecting = producer
      .connect()
      .then(() => {
        connected = true;
        logger.info('Kafka producer connected');
        return producer;
      })
      .finally(() => {
        connecting = undefined;
      });
  }

  return connecting;
}

// Waits for any connection attempt to finish, then disconnects.
async function disconnectKafka() {
  if (connecting) await connecting.catch(() => {});
  await producer.disconnect();
  connected = false;
}

module.exports = { kafka, producer, connectKafka, disconnectKafka };
