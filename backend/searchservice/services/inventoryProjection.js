const { z } = require('zod');
const { withTransaction } = require('../../shared/transaction');
const validation = require('../../shared/inventoryCounts').createInventoryValidation(z);

// Stores the newest seat counts per train run and class, and queues them for indexing.
function createInventoryProjection(pool) {
  // Lets one seat count change run at a time, across all copies of this service.
  async function lockInventory(client) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('search:inventory'))");
  }

  // A run ID must always mean the same schedule and date. Anything else is corrupt data.
  async function checkRunIdentity(client, data) {
    const {
      rows: [row],
    } = await client.query('SELECT payload FROM inventory_snapshots WHERE run_id=$1 LIMIT 1', [
      data.runId,
    ]);

    const previous = row?.payload;
    if (
      previous &&
      (previous.scheduleId !== data.scheduleId || previous.originDate !== data.originDate)
    ) {
      throw new validation.InventoryError('INVENTORY_RUN_IDENTITY_CHANGED');
    }
  }

  // Saves the counts only when they are newer than the stored ones. Returns whether they were.
  async function saveIfNewer(client, data) {
    const result = await client.query(
      `INSERT INTO inventory_snapshots(run_id, class_code, source_revision, as_of, payload)
       VALUES($1, $2, $3, $4, $5)
       ON CONFLICT(run_id, class_code) DO UPDATE SET
         source_revision=EXCLUDED.source_revision, as_of=EXCLUDED.as_of,
         payload=EXCLUDED.payload, index_revision=inventory_snapshots.index_revision+1
       WHERE inventory_snapshots.source_revision < EXCLUDED.source_revision
         OR (inventory_snapshots.source_revision = EXCLUDED.source_revision
           AND inventory_snapshots.as_of < EXCLUDED.as_of)`,
      [data.runId, data.classCode, data.revision, data.asOf, data],
    );

    if (!result.rowCount) return false;
    await client.query(
      `INSERT INTO inventory_index_jobs(run_id, class_code) VALUES($1, $2)
       ON CONFLICT(run_id, class_code) DO UPDATE SET attempts=0, next_attempt_at=NOW()`,
      [data.runId, data.classCode],
    );
    return true;
  }

  // Applies one event. Snapshot copies get a new ID each time, so only live Kafka events are
  // checked and remembered by ID.
  async function apply(input, { snapshot = false } = {}) {
    const event = validation.validateEvent(input);
    const { data } = event;
    return withTransaction(pool, async (client) => {
      await lockInventory(client);
      if (!snapshot) {
        const known = await client.query(
          'SELECT 1 FROM processed_inventory_events WHERE event_id=$1',
          [event.id],
        );

        if (known.rowCount) return { status: 'duplicate' };
      }

      await checkRunIdentity(client, data);
      const status = (await saveIfNewer(client, data)) ? 'accepted' : 'stale';
      if (!snapshot) {
        await client.query(
          `INSERT INTO processed_inventory_events(event_id, run_id, class_code, source_revision, status)
           VALUES($1, $2, $3, $4, $5)`,
          [event.id, data.runId, data.classCode, data.revision, status],
        );
      }

      return { status };
    });
  }

  // Queues every stored row for indexing again, after an index is created or rebuilt.
  function queueAll() {
    return withTransaction(pool, async (client) => {
      await lockInventory(client);

      const result = await client.query(
        `WITH changed AS (
           UPDATE inventory_snapshots SET index_revision=index_revision+1
           RETURNING run_id, class_code
         )
         INSERT INTO inventory_index_jobs SELECT run_id, class_code, 0, NOW() FROM changed
         ON CONFLICT(run_id, class_code) DO UPDATE SET attempts=0, next_attempt_at=NOW()`,
      );

      return result.rowCount;
    });
  }

  // Counts the rows still waiting to be indexed.
  async function pending() {
    return Number(
      (await pool.query('SELECT count(*) AS count FROM inventory_index_jobs')).rows[0].count,
    );
  }

  return { apply, queueAll, pending };
}

module.exports = { createInventoryProjection, ...validation };
