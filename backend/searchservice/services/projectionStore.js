const { withTransaction } = require('../../shared/transaction');

// Keeps a copy of the catalogue in PostgreSQL. Elasticsearch is only a search index; it can always
// be rebuilt from here.
function createProjectionStore(pool) {
  // Adds an item to the indexing queue. An item already waiting is not added twice.
  async function enqueue(client, type, id) {
    if (!['STATION', 'TRAIN', 'SCHEDULE'].includes(type)) return;
    await client.query(
      `INSERT INTO index_jobs(entity_type,entity_id) VALUES($1,$2)
    ON CONFLICT(entity_type,entity_id) DO UPDATE SET next_attempt_at=NOW(),attempts=0`,
      [type, id],
    );
  }

  // Queues every schedule that uses a changed station or train, because its search document
  // contains their names.
  async function fanout(client, type, id) {
    if (!['STATION', 'TRAIN'].includes(type)) return;

    const { rows } = await client.query(
      `UPDATE catalog_entities e SET index_revision=e.index_revision+1,updated_at=NOW()
    FROM schedule_dependencies d WHERE d.dependency_type=$1 AND d.dependency_id=$2
      AND e.entity_type='SCHEDULE' AND e.entity_id=d.schedule_id RETURNING e.entity_id`,
      [type, id],
    );

    for (const row of rows) await enqueue(client, 'SCHEDULE', row.entity_id);
  }

  // Saves an item only when it is newer than the stored copy, then queues it. Returns whether it
  // was saved.
  async function upsert(client, type, data) {
    const result = await client.query(
      `INSERT INTO catalog_entities(entity_type,entity_id,source_revision,payload)
   VALUES($1,$2,$3,$4) ON CONFLICT(entity_type,entity_id) DO UPDATE SET
     source_revision=EXCLUDED.source_revision,payload=EXCLUDED.payload,index_revision=catalog_entities.index_revision+1,updated_at=NOW()
   WHERE catalog_entities.source_revision<EXCLUDED.source_revision RETURNING entity_id`,
      [type, data.id, data.revision, data],
    );

    if (result.rowCount) {
      await enqueue(client, type, data.id);
      await fanout(client, type, data.id);
    }

    return Boolean(result.rowCount);
  }

  // Saves the train and stations that arrive inside a schedule event, and remembers which
  // ones it uses. A later change to one of them then refreshes this schedule too.
  async function saveDependencies(client, schedule) {
    await client.query('DELETE FROM schedule_dependencies WHERE schedule_id=$1', [schedule.id]);
    if (schedule.deleted) return;

    // The map removes repeats, such as a route that visits one station twice.
    const dependencies = new Map();
    dependencies.set('TRAIN:' + schedule.train.id, { type: 'TRAIN', data: schedule.train });
    for (const { station } of schedule.route.stops) {
      dependencies.set('STATION:' + station.id, { type: 'STATION', data: station });
    }

    for (const { type, data } of dependencies.values()) {
      await upsert(client, type, data);
      await client.query(
        `INSERT INTO schedule_dependencies(schedule_id, dependency_type, dependency_id)
         VALUES($1, $2, $3) ON CONFLICT DO NOTHING`,
        [schedule.id, type, data.id],
      );
    }
  }

  // Lets one catalogue change run at a time, across all copies of this service. The writes
  // are short, and this rules out deadlocks between overlapping schedule updates.
  async function lockProjection(client) {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('searchservice:catalog-projection'))",
    );
  }

  // Applies one catalogue event. The result says whether it was new ("accepted"), older than
  // what is stored ("stale") or already handled ("duplicate").
  function apply(event) {
    return withTransaction(pool, async (client) => {
      await lockProjection(client);

      const known = await client.query('SELECT status FROM processed_events WHERE event_id=$1', [
        event.id,
      ]);

      if (known.rowCount) return { status: 'duplicate' };

      const { type, id, version } = event.aggregate;
      const accepted = await upsert(client, type, event.data);
      if (accepted && type === 'SCHEDULE') await saveDependencies(client, event.data);

      const status = accepted ? 'accepted' : 'stale';
      await client.query(
        `INSERT INTO processed_events(event_id, entity_type, entity_id, entity_revision, status)
         VALUES($1, $2, $3, $4, $5)`,
        [event.id, type, id, version, status],
      );
      return { status };
    });
  }

  // Queues everything for indexing again. Used after a mapping change or an admin rebuild.
  function queueAll() {
    return withTransaction(pool, async (client) => {
      await lockProjection(client);

      const result = await client.query(
        `WITH changed AS (
           UPDATE catalog_entities SET index_revision=index_revision+1
           WHERE entity_type IN ('STATION','TRAIN','SCHEDULE') RETURNING entity_type, entity_id
         )
         INSERT INTO index_jobs(entity_type, entity_id) SELECT entity_type, entity_id FROM changed
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET next_attempt_at=NOW(), attempts=0`,
      );

      return result.rowCount;
    });
  }

  // Counts the items still waiting to be indexed.
  async function pending() {
    return Number((await pool.query('SELECT count(*) AS count FROM index_jobs')).rows[0].count);
  }

  // Reports whether the first full copy of the catalogue has finished.
  async function initialized() {
    return Boolean(
      (await pool.query("SELECT 1 FROM search_metadata WHERE key='initial_sync_completed'"))
        .rowCount,
    );
  }

  return { apply, queueAll, pending, initialized };
}

module.exports = { createProjectionStore };
