const { validateEvent } = require('./catalogValidation');
const shared = require('../../shared/snapshotSync');

// Copies the admin catalogue into the search database and records the first success,
// which the service needs before it reports itself ready.
function createCatalogSync({ pool, ...options }) {
  // Saves the time of the last complete copy.
  async function markComplete(value) {
    await pool.query(
      `INSERT INTO search_metadata(key, value) VALUES('initial_sync_completed', $1)
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
      [value],
    );
  }

  return shared.createCatalogSync({ ...options, validateEvent, markComplete });
}

module.exports = { createCatalogSync };
