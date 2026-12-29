const { createCatalogStore } = require('./catalog');
const { createCatalogConsumer } = require('../consumers/catalog');
const { createCatalogSync } = require('./catalogSync');
const { createMaterializer } = require('./materializer');
const { createAvailability } = require('./availability');
const { createRunService } = require('./runs');
const { createOutboxPublisher } = require('./outbox');
const { startPolling } = require('../../shared/polling');

// Connects the parts of the inventory service and starts its background jobs.
function createRuntime({ prisma, kafka, config, logger }) {
  const projection = createCatalogStore({ prisma, config });
  const consumer = createCatalogConsumer({ kafka, config, projection, logger });
  const sync = createCatalogSync({ prisma, config, projection, logger });
  const materializer = createMaterializer({ prisma, logger });
  const runs = createRunService({ prisma });

  const producer = kafka.producer({
    allowAutoTopicCreation: false,
    idempotent: true,
    maxInFlightRequests: 1,
  });
  const publisher = createOutboxPublisher({
    prisma,
    logger,
    // Sends one seat count event and waits until Kafka has stored it.
    send: (event, key) =>
      producer.send({
        topic: config.inventoryTopic,
        acks: -1,
        messages: [{ key, value: JSON.stringify(event) }],
      }),
  });

  const state = { synced: false, initializing: true };
  let stopSync;
  const stops = [];

  // Repeats a background job and logs a failed run instead of crashing the service.
  function poll(work, errorMessage, intervalMs) {
    stops.push(startPolling(work, { intervalMs, onError: () => logger.error(errorMessage) }));
  }

  // The service is ready once the first set of dated train runs has been built.
  async function buildRuns() {
    await materializer.run();
    if (state.synced && (await prisma.inventoryJob.count()) === 0) state.initializing = false;
  }

  // Starts reading events and the four repeating jobs: build runs, publish counts, expire holds
  // and open new dates.
  async function start() {
    await prisma.$queryRaw`SELECT 1`;
    state.synced = await projection.initialized();
    await producer.connect();
    await consumer.start();
    await projection.rollWindow();
    poll(buildRuns, 'Inventory initialization cycle failed');
    poll(() => publisher.publishPending(), 'Inventory outbox cycle failed');
    poll(() => runs.expire(), 'Inventory hold expiry cycle failed', 5000);
    poll(() => projection.rollWindow(), 'Inventory date window refresh failed', 3600000);
    stopSync = sync.start(async () => {
      state.synced = true;
    });
  }

  // Ready means the catalogue was copied, the first runs were built, and the database and Kafka
  // work.
  async function ready() {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return state.synced && !state.initializing && consumer.state.ready;
    } catch {
      return false;
    }
  }

  // Lets running jobs finish, then disconnects.
  async function stop() {
    if (stopSync) await stopSync();
    for (const stop of stops) await stop();
    await consumer.stop();
    await producer.disconnect();
  }

  return {
    start,
    ready,
    stop,
    state,
    projection,
    materializer,
    publisher,
    consumer,
    availability: createAvailability({ prisma }),
    runs,
  };
}

module.exports = { createRuntime };
