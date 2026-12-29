const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { validateEvent, CatalogError } = require('../services/catalogValidation');

// Listens for station, train and schedule changes made by admins. The database work is
// saved before the Kafka offset moves forward.
function createCatalogConsumer({ kafka, config, projection, logger }) {
  return createReliableConsumer({
    kafka,
    logger,
    groupId: config.kafkaGroupId,
    topics: [config.catalogTopic],
    dlqTopic: config.dlqTopic,
    PermanentError: CatalogError,
    errorCodes: { message: 'INVALID_CATALOG_MESSAGE', json: 'INVALID_CATALOG_JSON' },
    logMessages: {
      retry: 'Inventory projection temporarily unavailable',
      deadLetter: 'Catalogue event moved to inventory dead-letter topic',
      crash: 'Inventory catalogue consumer crashed; pending offsets will be retried',
    },
    // Checks the event, then saves it.
    handle: (event) => projection.apply(validateEvent(event)),
  });
}

module.exports = { createCatalogConsumer };
