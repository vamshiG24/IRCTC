const { randomUUID } = require('node:crypto');
const { NotificationError } = require('../services/email');

function createNotificationConsumer({ kafka, config, handleEmail, logger }) {
  const consumer = kafka.consumer({
    groupId: config.kafkaGroupId, allowAutoTopicCreation: false,
    sessionTimeout: 60000, heartbeatInterval: 3000,
    maxBytesPerPartition: 262144,
  });
  const producer = kafka.producer({ allowAutoTopicCreation: false, idempotent: true, maxInFlightRequests: 1 });
  const state = { ready: false };
  consumer.on(consumer.events.GROUP_JOIN, () => { state.ready = true; });
  consumer.on(consumer.events.CRASH, () => { state.ready = false; logger.error('Kafka consumer crashed; uncommitted messages will be retried'); });
  consumer.on(consumer.events.DISCONNECT, () => { state.ready = false; });

  async function start() {
    await producer.connect();
    await consumer.connect();
    await consumer.subscribe({ topic: config.notificationTopic, fromBeginning: true });
    await consumer.run({
      autoCommit: false,
      eachMessage: async ({ topic, partition, message, heartbeat }) => {
        let event;
        const timer = setInterval(() => heartbeat().catch(() => {}), 5000);
        try {
          try {
            if (!message.value || message.value.length > 16384) throw new NotificationError('INVALID_EVENT');
            try { event = JSON.parse(message.value.toString('utf8')); }
            catch { throw new NotificationError('INVALID_JSON'); }
            await handleEmail(event, heartbeat);
          } catch (error) {
            if (!(error instanceof NotificationError)) {
              // KafkaJS restarts consumers only for retriable failures. Do not
              // dead-letter DB outages or busy leases, and keep the offset pending.
              const retry = new Error('Notification processing temporarily unavailable');
              retry.retriable = true;
              throw retry;
            }
            // Do not copy emails, OTPs, or raw SMTP errors into the DLQ.
            const record = {
              id: randomUUID(), eventId: typeof event?.id === 'string' && /^[a-f0-9-]{36}$/i.test(event.id) ? event.id : null,
              reason: error.code, source: { topic, partition, offset: message.offset },
              failedAt: new Date().toISOString(),
            };
            await producer.send({ topic: config.dlqTopic, acks: -1, messages: [{ key: record.eventId, value: JSON.stringify(record) }] });
            logger.error('Notification moved to dead-letter topic', { eventId: record.eventId, reason: record.reason });
          }
          // Commit only after SMTP acceptance, duplicate/expiry handling, or DLQ acknowledgement.
          await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
        } finally { clearInterval(timer); }
      },
    });
    logger.info('Kafka notification consumer started', { topic: config.notificationTopic, groupId: config.kafkaGroupId });
  }

  async function stop() {
    state.ready = false;
    await consumer.stop();
    await consumer.disconnect();
    await producer.disconnect();
  }
  return { start, stop, state, consumer };
}

module.exports = { createNotificationConsumer };
