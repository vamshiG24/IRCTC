const { nextRetryAt, repeatUntilIdle } = require('../../shared/polling');
const { withTransaction } = require('../../shared/transaction');

const properties = {
  runId: { type: 'keyword' },
  runKey: { type: 'keyword' },
  scheduleId: { type: 'keyword' },
  originDate: { type: 'date', format: 'strict_date' },
  revision: { type: 'long' },
  classCode: { type: 'keyword' },
  status: { type: 'keyword' },
  asOf: { type: 'date' },
  validUntil: { type: 'date' },
  stopCount: { type: 'integer' },
  total: { type: 'integer' },
  encoding: { type: 'keyword' },
  counts: { type: 'binary' },
  stops: { type: 'object', enabled: false },
};

// Creates the index of seat counts and writes documents to it.
function createInventoryIndex(elastic, prefix) {
  const name = prefix + '-availability';

  // Creates the index if it is missing. Returns true when it is new and must be filled.
  async function ensure() {
    if (await elastic.indices.exists({ index: name })) return false;
    try {
      await elastic.indices.create({
        index: name,
        settings: { number_of_shards: 1, number_of_replicas: 0 },
        mappings: { dynamic: 'strict', properties },
      });
      return true;
    } catch (error) {
      if (error.meta?.body?.error?.type !== 'resource_already_exists_exception') throw error;
      return false;
    }
  }

  // Saves the counts of one run and class. An older version that arrives late is ignored.
  async function write(row) {
    const value = Number(row.index_revision);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error('Invalid inventory index revision');
    }

    try {
      await elastic.index({
        index: name,
        id: row.run_id + ':' + row.class_code,
        document: { ...row.payload, runKey: row.payload.scheduleId + ':' + row.payload.originDate },
        version: value,
        version_type: 'external_gte',
      });
    } catch (error) {
      if (error.meta?.body?.error?.type !== 'version_conflict_engine_exception') throw error;
    }
  }

  // Makes recent writes visible to searches.
  const refresh = () => elastic.indices.refresh({ index: name });
  return { name, ensure, write, refresh };
}

// Copies changed seat counts from PostgreSQL to Elasticsearch.
function createInventoryIndexer({ pool, index, logger }) {
  // Indexes the longest-waiting row, or schedules a retry. Returns false when none is left.
  async function indexNext(client) {
    const {
      rows: [job],
    } = await client.query(
      `SELECT * FROM inventory_index_jobs WHERE next_attempt_at <= NOW()
       ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );

    if (!job) return false;

    const {
      rows: [row],
    } = await client.query('SELECT * FROM inventory_snapshots WHERE run_id=$1 AND class_code=$2', [
      job.run_id,
      job.class_code,
    ]);

    try {
      await index.write(row);
    } catch {
      const attempts = job.attempts + 1;
      await client.query(
        `UPDATE inventory_index_jobs SET attempts=$3, next_attempt_at=$4
         WHERE run_id=$1 AND class_code=$2`,
        [job.run_id, job.class_code, attempts, nextRetryAt(attempts)],
      );
      logger.warn('Inventory indexing will be retried', { runId: job.run_id, attempts });
      return true;
    }

    await client.query('DELETE FROM inventory_index_jobs WHERE run_id=$1 AND class_code=$2', [
      job.run_id,
      job.class_code,
    ]);
    return true;
  }

  // Indexes up to `limit` rows, then makes them visible to searches.
  async function run({ limit = 20 } = {}) {
    const count = await repeatUntilIdle(
      () => withTransaction(pool, indexNext, { begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ' }),
      limit,
    );

    if (count) await index.refresh();
    return count;
  }

  return { run };
}

module.exports = { createInventoryIndex, createInventoryIndexer };
