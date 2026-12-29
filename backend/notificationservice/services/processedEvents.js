const { randomUUID } = require('node:crypto');

// The error used when another consumer has taken over an event.
function leaseLost() {
  return new Error('Notification processing lease lost');
}

// Remembers which events were handled, so a repeated Kafka message does not send a second email.
function createProcessedEventStore(pool, { leaseSeconds = 300 } = {}) {
  // Takes an event for a limited time. If this process crashes, the time runs out and another one
  // can take over.
  async function claim(event) {
    const owner = randomUUID();

    const result = await pool.query(
      `
      INSERT INTO processed_events (event_id, event_type, status, lease_owner, lease_until, attempts)
      VALUES ($1, $2, 'processing', $3, NOW() + $4 * INTERVAL '1 second', 1)
      ON CONFLICT (event_id) DO UPDATE SET
        status = 'processing', lease_owner = EXCLUDED.lease_owner, lease_until = EXCLUDED.lease_until,
        event_type = COALESCE(processed_events.event_type, EXCLUDED.event_type),
        attempts = processed_events.attempts + 1, last_error_code = NULL, updated_at = NOW()
      WHERE processed_events.status = 'failed'
        OR (processed_events.status = 'processing' AND processed_events.lease_until <= NOW())
      RETURNING event_id`,
      [event.id, event.type, owner, leaseSeconds],
    );

    if (result.rowCount) return { owner };

    const { rows } = await pool.query('SELECT status FROM processed_events WHERE event_id = $1', [
      event.id,
    ]);

    if (['sent', 'expired'].includes(rows[0]?.status)) return { duplicate: true };
    throw new Error('Notification is being processed');
  }

  // Extends the claim while a slow email is still being sent.
  async function renew(eventId, owner) {
    const result = await pool.query(
      `UPDATE processed_events
      SET lease_until = NOW() + $3 * INTERVAL '1 second', updated_at = NOW()
      WHERE event_id = $1 AND lease_owner = $2 AND status = 'processing' AND lease_until > NOW()`,
      [eventId, owner, leaseSeconds],
    );

    if (!result.rowCount) throw leaseLost();
  }

  // Records the final result: sent, expired or failed.
  async function finish(eventId, owner, status, errorCode = null) {
    if (!['sent', 'expired', 'failed'].includes(status)) {
      throw new Error('Invalid processing outcome');
    }

    // Repeating the same completion is safe if the first SQL response was lost.
    const result = await pool.query(
      `UPDATE processed_events SET
      status = $3, lease_owner = NULL, lease_until = NULL,
      processed_at = CASE WHEN $3 IN ('sent', 'expired') THEN COALESCE(processed_at, NOW()) ELSE NULL END,
      last_error_code = $4, updated_at = NOW()
      WHERE event_id = $1 AND ((status = 'processing' AND lease_owner = $2)
        OR (status = $3 AND lease_owner IS NULL)) RETURNING event_id`,
      [eventId, owner, status, errorCode],
    );

    if (!result.rowCount) throw leaseLost();
  }

  return { claim, renew, finish };
}

module.exports = { createProcessedEventStore };
