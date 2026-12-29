const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { EventError } = require('../services/events');

// Listens for payment results and for inventory changes such as a cancelled train.
function createConsumer({ kafka, config, handler, logger }) {
  return createReliableConsumer({
    kafka,
    logger,
    groupId: config.kafkaGroupId,
    topics: [config.paymentEventTopic, config.inventoryTopic],
    dlqTopic: config.dlqTopic,
    PermanentError: EventError,
    errorCodes: { message: 'INVALID_SAGA_MESSAGE', json: 'INVALID_SAGA_JSON' },
    logMessages: {
      retry: 'Booking event processing temporarily unavailable',
      deadLetter: 'Booking event moved to dead-letter topic',
    },
    // Chooses the handler by topic.
    handle: (event, { topic }) =>
      topic === config.paymentEventTopic ? handler.payment(event) : handler.inventory(event),
  });
}

module.exports = { createConsumer };
