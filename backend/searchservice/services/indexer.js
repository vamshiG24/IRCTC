const { documentFor } = require('./documents');
const { nextRetryAt, repeatUntilIdle, startPolling } = require('../../shared/polling');
const { withTransaction } = require('../../shared/transaction');

// Copies changed stations, trains and schedules from PostgreSQL to Elasticsearch.
function createIndexer({ pool, indexStore, logger }) {
  // Indexes the oldest waiting item. A failure is saved as a retry, so one broken item does
  // not stop the others. Returns false when there is nothing to index.
  async function indexNext(client) {
    const {
      rows: [job],
    } = await client.query(
      `SELECT * FROM index_jobs WHERE next_attempt_at <= NOW()
       ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );

    if (!job) return false;
    const { entity_type: entityType, entity_id: entityId } = job;
    try {
      const {
        rows: [entity],
      } = await client.query(
        'SELECT * FROM catalog_entities WHERE entity_type=$1 AND entity_id=$2',
        [entityType, entityId],
      );

      await indexStore.write(entityType, entityId, await documentFor(client, entity));
    } catch {
      const attempts = job.attempts + 1;
      await client.query(
        `UPDATE index_jobs SET attempts=$3, next_attempt_at=$4
         WHERE entity_type=$1 AND entity_id=$2`,
        [entityType, entityId, attempts, nextRetryAt(attempts)],
      );
      logger.warn('Search indexing will be retried', { entityType, entityId, attempts });
      return true;
    }

    await client.query('DELETE FROM index_jobs WHERE entity_type=$1 AND entity_id=$2', [
      entityType,
      entityId,
    ]);
    return true;
  }

  // Indexes up to `limit` items. Repeatable read gives each document one consistent view of
  // the schedule, its train and its stations.
  async function run({ limit = 20 } = {}) {
    const processed = await repeatUntilIdle(
      () => withTransaction(pool, indexNext, { begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ' }),
      limit,
    );

    if (processed) await indexStore.refresh();
    return processed;
  }

  // Repeats every second. `afterCycle` lets the runtime notice when the first build is done.
  function start(afterCycle = async () => {}) {
    return startPolling(() => run().then(afterCycle), {
      // The loop tries again by itself; this only logs the failure.
      onError: () => logger.error('Search indexing cycle failed'),
    });
  }

  return { run, start };
}

module.exports = { createIndexer };
