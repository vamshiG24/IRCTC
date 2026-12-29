const { createProjectionStore } = require('./projectionStore');
const { createIndexStore } = require('./indexStore');
const { createIndexer } = require('./indexer');
const { createCatalogSync } = require('./catalogSync');
const { createCatalogConsumer } = require('../consumers/catalog');
const { createSearchQueries } = require('./search');
const { createInventoryProjection } = require('./inventoryProjection');
const { createInventoryIndex, createInventoryIndexer } = require('./inventoryIndex');
const { createInventoryConsumer } = require('../consumers/inventory');
const { createInventorySync } = require('./inventorySync');
const { startPolling } = require('../../shared/polling');

// Connects the parts of the search service: two consumers, two syncs, two indexers and the
// queries.
function createRuntime({ pool, elastic, kafka, config, logger }) {
  const projection = createProjectionStore(pool);
  const indexStore = createIndexStore(elastic, config.indexPrefix);
  const indexer = createIndexer({ pool, indexStore, logger });
  const sync = createCatalogSync({ pool, projection, config, logger });
  const consumer = createCatalogConsumer({ kafka, config, projection, logger });

  const inventoryProjection = createInventoryProjection(pool);
  const inventoryIndex = createInventoryIndex(elastic, config.indexPrefix);

  const inventoryIndexer = createInventoryIndexer({ pool, index: inventoryIndex, logger });

  const inventoryConsumer = createInventoryConsumer({
    kafka,
    config,
    projection: inventoryProjection,
    pool,
    logger,
  });
  const inventorySync = createInventorySync({
    pool,
    projection: inventoryProjection,
    config,
    logger,
  });

  const state = { initializing: true, synced: false };
  let stopIndexer;
  let stopSync;
  let stopInventorySync;
  let stopInventoryIndexer;

  // Prepares the indexes, then starts reading events, syncing and indexing.
  async function start() {
    await pool.query('SELECT event_id FROM processed_events LIMIT 0');
    const changed = await indexStore.ensure();
    if (changed) await projection.queueAll();
    await indexStore.markSchemaReady();
    state.synced = await projection.initialized();
    if (await inventoryIndex.ensure()) await inventoryProjection.queueAll();
    await consumer.start();
    await inventoryConsumer.start();

    stopInventoryIndexer = startPolling(() => inventoryIndexer.run(), {
      // The loop tries again by itself; this only logs the failure.
      onError: () => logger.error('Inventory indexing cycle failed'),
    });
    stopInventorySync = inventorySync.start();
    stopIndexer = indexer.start(async () => {
      if (state.initializing && state.synced && (await projection.pending()) === 0) {
        await indexStore.refresh();
        state.initializing = false;
      }
    });
    stopSync = sync.start(async () => {
      state.synced = true;
    });
  }

  // Ready means the catalogue was copied and indexed, and that PostgreSQL, Elasticsearch and Kafka
  // work.
  async function ready() {
    try {
      await pool.query('SELECT 1');
      await elastic.ping();
      return consumer.state.ready && state.synced && !state.initializing;
    } catch {
      return false;
    }
  }

  // Rebuilds every search document. The service reports "not ready" until it is finished.
  async function reindex() {
    await indexStore.ensure();
    await inventoryIndex.ensure();
    const count = (await projection.queueAll()) + (await inventoryProjection.queueAll());
    state.initializing = true;
    return count;
  }

  // Lets running jobs finish, then disconnects.
  async function stop() {
    if (stopSync) await stopSync();
    if (stopInventorySync) await stopInventorySync();
    await consumer.stop();
    await inventoryConsumer.stop();
    if (stopInventoryIndexer) await stopInventoryIndexer();
    if (stopIndexer) await stopIndexer();
  }

  return {
    start,
    ready,
    reindex,
    stop,
    state,
    projection,
    indexStore,
    indexer,
    sync,
    consumer,
    inventoryProjection,
    inventoryIndex,
    inventoryIndexer,
    inventoryConsumer,
    inventorySync,
    queries: createSearchQueries(indexStore, {
      maxAgeSeconds: config.inventoryMaxAgeSeconds,
      // Without live events the counts cannot be trusted.
      online: () => inventoryConsumer.state.ready,
    }),
  };
}

module.exports = { createRuntime };
