const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { PaymentError } = require('./payments');

// Listens for commands from the booking service: start, cancel or refund a payment.
function createConsumer({ kafka, config, handler, logger }) {
  return createReliableConsumer({
    kafka,
    logger,
    groupId: config.groupId,
    topics: [config.commandTopic],
    dlqTopic: config.dlqTopic,
    PermanentError: PaymentError,
    errorCodes: { message: 'INVALID_SAGA_MESSAGE', json: 'INVALID_SAGA_JSON' },
    logMessages: {
      retry: 'Payment event processing temporarily unavailable',
      deadLetter: 'Payment event moved to dead-letter topic',
    },
    // The payment service checks the signature itself.
    handle: (command) => handler.handle(command),
  });
}

module.exports = { createConsumer };
