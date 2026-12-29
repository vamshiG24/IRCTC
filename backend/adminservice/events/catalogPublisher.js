const { catalogKey } = require('../../shared/catalog');
const { nextRetryAt, repeatUntilIdle, startPolling } = require('../../shared/polling');
const { withTransaction } = require('../../shared/transaction');

// Sends saved catalogue events to Kafka (the outbox pattern). A crash just after Kafka
// accepts an event can send it twice, so consumers ignore event IDs they already know.
function createCatalogPublisher({ pool, send, logger }) {
  // Sends the oldest waiting event. Earlier versions of the same item go first.
  // Returns false when there is nothing to send.
  async function publishNext(client) {
    await client.query("SET LOCAL statement_timeout = '5s'");

    const {
      rows: [row],
    } = await client.query(`
      SELECT e.* FROM admin_outbox_events e
      WHERE e.published_at IS NULL AND e.next_attempt_at <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM admin_outbox_events earlier
          WHERE earlier.entity_type = e.entity_type AND earlier.entity_id = e.entity_id
            AND earlier.entity_version < e.entity_version AND earlier.published_at IS NULL
        )
      ORDER BY e.occurred_at, e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);

    if (!row) return false;
    try {
      await send(row.payload, catalogKey(row.payload));
    } catch {
      const attempts = row.attempts + 1;
      await client.query(
        'UPDATE admin_outbox_events SET attempts=$2, next_attempt_at=$3 WHERE event_id=$1',
        [row.event_id, attempts, nextRetryAt(attempts)],
      );
      logger.warn('Catalogue publication will be retried', { eventId: row.event_id, attempts });
      return true;
    }

    await client.query('UPDATE admin_outbox_events SET published_at=NOW() WHERE event_id=$1', [
      row.event_id,
    ]);
    return true;
  }

  // Sends up to `limit` waiting events, each in its own transaction.
  function publishPending({ limit = 20 } = {}) {
    return repeatUntilIdle(() => withTransaction(pool, publishNext), limit);
  }

  // Checks for waiting events every second. Returns a function that stops it.
  function start() {
    return startPolling(publishPending, {
      // The loop tries again by itself; this only logs the failure.
      onError: () => logger.error('Catalogue outbox polling failed'),
    });
  }

  return { publishPending, start };
}

module.exports = { createCatalogPublisher };
