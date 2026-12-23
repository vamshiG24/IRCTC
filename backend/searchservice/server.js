const config = require('./config');
const { workerCount, launch } = require('../shared/httpCluster');
const workers = workerCount(process.env.SEARCH_WORKERS || process.env.WEB_CONCURRENCY || '1');
if (workers === 1) require('./singleServer');
else launch({ service: 'searchservice', workers, workerFile: require.resolve('./httpWorker'), logger: require('./config/logger'), primary() {
  const { pool } = require('./config/database');
  const { elastic } = require('./config/elasticsearch');
  const runtime = require('./services/runtime').createRuntime({ pool, elastic, kafka: require('./config/kafka'), config, logger: require('./config/logger') });
  return {
    start: () => runtime.start(),
    health: async () => ({ ready: await runtime.ready(), inventoryReady: runtime.inventoryConsumer.state.ready }),
    commands: { reindex: () => runtime.reindex() },
    stop: async () => { await runtime.stop(); await elastic.close(); await pool.end(); },
  };
} });
