const { readSnapshot, startSyncLoop } = require('../../shared/snapshotSync');

// Copies seat counts from the inventory service. Kafka sends live changes; this fills an
// empty database and repairs anything that was missed.
function createInventorySync({ pool, projection, config, logger, fetcher = fetch }) {
  let stopped = false;
  let running = false;

  // Copies every train run once. Pages are small because each run carries a large
  // block of seat counts.
  async function sync() {
    if (running) throw new Error('Inventory sync already running');
    running = true;
    try {
      if (!config.inventorySyncSecret || config.inventorySyncSecret.length < 32) {
        throw new Error('Configure inventory synchronization');
      }

      await readSnapshot({
        fetcher,
        baseUrl: config.inventoryServiceUrl,
        path: '/internal/inventory/snapshot',
        params: { limit: '1' },
        headers: { 'X-Inventory-Sync-Key': config.inventorySyncSecret },
        label: 'Inventory',
        timeoutMs: 35000,
        maxBytes: 4000000,
        maxEvents: 8,
        // Lets a shutdown stop the copy between two pages.
        isStopped: () => stopped,
        // Copied counts are saved in the same way as live ones, but their event IDs are not
        // remembered.
        onEvent: (event) => projection.apply(event, { snapshot: true }),
      });

      await pool.query(
        `INSERT INTO search_metadata(key, value) VALUES('inventory_sync_completed', $1)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
        [{ completedAt: new Date().toISOString() }],
      );
      logger.info('Inventory synchronization complete');
    } finally {
      running = false;
    }
  }

  // Keeps the copy fresh in the background.
  function start() {
    return startSyncLoop({
      sync,
      // The loop retries by itself; this only logs the failure.
      onFailure: (attempts) =>
        logger.warn('Inventory synchronization will be retried', { attempts }),
      // Tells a copy that is still running to stop at the next page.
      onStop: () => {
        stopped = true;
      },
    });
  }

  return { sync, start };
}

module.exports = { createInventorySync };
