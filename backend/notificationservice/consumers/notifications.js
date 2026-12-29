const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { NotificationError } = require('../services/email');

// Listens for "send this email" events. The offset moves forward only after the email was
// accepted, skipped as a duplicate or expired, or recorded in the dead-letter topic.
function createNotificationConsumer({ kafka, config, handleEmail, logger }) {
  const reliable = createReliableConsumer({
    kafka,
    logger,
    groupId: config.kafkaGroupId,
    topics: [config.notificationTopic],
    dlqTopic: config.dlqTopic,
    PermanentError: NotificationError,
    errorCodes: { message: 'INVALID_EVENT', json: 'INVALID_JSON' },
    logMessages: {
      retry: 'Notification processing temporarily unavailable',
      deadLetter: 'Notification moved to dead-letter topic',
      crash: 'Kafka consumer crashed; uncommitted messages will be retried',
    },
    maxMessageBytes: 16384,
    maxBytesPerPartition: 262144,
    // The heartbeat tells Kafka this consumer is alive during a slow email.
    handle: (event, { heartbeat }) => handleEmail(event, heartbeat),
  });

  // Starts reading and logs which topic is being used.
  async function start() {
    await reliable.start();
    logger.info('Kafka notification consumer started', {
      topic: config.notificationTopic,
      groupId: config.kafkaGroupId,
    });
  }

  return { ...reliable, start };
}

module.exports = { createNotificationConsumer };
