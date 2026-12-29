const config = require('./config');
const { workerCount, launch } = require('../shared/httpCluster');
const workers = workerCount(process.env.SEARCH_WORKERS || process.env.WEB_CONCURRENCY || '1');
if (workers === 1) {
  require('./singleServer');
} else {
  launch({
    service: 'searchservice',
    workers,
    workerFile: require.resolve('./httpWorker'),
    logger: require('./config/logger'),
    // The work done once by the primary process: Kafka, syncing and indexing.
    primary() {
      const { pool } = require('./config/database');
      const { elastic } = require('./config/elasticsearch');

      const runtime = require('./services/runtime').createRuntime({
        pool,
        elastic,
        kafka: require('./config/kafka'),
        config,
        logger: require('./config/logger'),
      });

      return {
        // Starts the background work.
        start: () => runtime.start(),
        // Collects the health news that is shared with the workers.
        health: async () => ({
          ready: await runtime.ready(),
          inventoryReady: runtime.inventoryConsumer.state.ready,
        }),
        // Lets the web workers ask this process to rebuild the index.
        commands: { reindex: () => runtime.reindex() },
        // Stops the background work, then closes the connections.
        stop: async () => {
          await runtime.stop();
          await elastic.close();
          await pool.end();
        },
      };
    },
  });
}
