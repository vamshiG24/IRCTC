const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { validateEvent, CatalogError } = require('../services/catalogValidation');

// Listens for station, train and schedule changes. They are saved in PostgreSQL first, so
// nothing is lost when Elasticsearch is down; the indexer copies them across later.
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
      retry: 'Search projection temporarily unavailable',
      deadLetter: 'Catalogue event moved to search dead-letter topic',
      crash: 'Search catalogue consumer crashed; pending offsets will be retried',
    },
    // Checks the event, then saves it.
    handle: (event) => projection.apply(validateEvent(event)),
  });
}

module.exports = { createCatalogConsumer };
