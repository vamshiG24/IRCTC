const { pool } = require('../config/database');
const { elastic } = require('../config/elasticsearch');
const config = require('../config');
const { createProjectionStore } = require('../services/projectionStore');
const { createIndexStore } = require('../services/indexStore');
const { createInventoryProjection } = require('../services/inventoryProjection');
const { createInventoryIndex } = require('../services/inventoryIndex');
(async () => {
  try {
    await createIndexStore(elastic, config.indexPrefix).ensure();
    await createInventoryIndex(elastic, config.indexPrefix).ensure();

    const count =
      (await createProjectionStore(pool).queueAll()) +
      (await createInventoryProjection(pool).queueAll());

    console.log(
      JSON.stringify({
        message: 'Search rebuild queued; the running indexers will process it',
        queuedJobs: count,
      }),
    );
  } finally {
    await elastic.close();
    await pool.end();
  }
})().catch(() => {
  console.error('Unable to queue search rebuild');
  process.exitCode = 1;
});
