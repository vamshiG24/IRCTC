const { snapshotsForRun } = require('./searchSnapshot');
const { nextRetryAt, repeatUntilIdle } = require('../../shared/polling');

// Saves the new seat counts of a run, one event per travel class. Called inside the same
// transaction as the seat change, so the two can never disagree.
async function recordAvailability(db, run, reason, now = new Date()) {
  const events = await snapshotsForRun(db, run, now);
  await db.inventoryOutboxEvent.createMany({
    data: events.map((event) => ({
      eventId: event.id,
      runId: run.id,
      revision: run.revision,
      classCode: event.data.classCode,
      payload: event,
      occurredAt: now,
    })),
  });
  return events[0];
}

// Sends saved seat count events to Kafka.
function createOutboxPublisher({ prisma, send, logger }) {
  // Sends the oldest waiting event. Older revisions of the same run go first, so search never
  // receives them out of order. Returns false when there is nothing to send.
  async function publishNext(db) {
    const [row] = await db.$queryRaw`
      SELECT e.* FROM inventory_outbox_events e
      WHERE e.published_at IS NULL AND e.next_attempt_at <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM inventory_outbox_events previous
          WHERE previous.run_id = e.run_id AND previous.revision < e.revision
            AND previous.published_at IS NULL
        )
      ORDER BY e.occurred_at, e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`;

    if (!row) return false;
    try {
      await send(row.payload, row.run_id);
    } catch {
      const attempts = row.attempts + 1;
      await db.inventoryOutboxEvent.update({
        where: { eventId: row.event_id },
        data: { attempts, nextAttemptAt: nextRetryAt(attempts) },
      });
      logger.warn('Inventory publication will be retried', { eventId: row.event_id, attempts });
      return true;
    }

    await db.inventoryOutboxEvent.update({
      where: { eventId: row.event_id },
      data: { publishedAt: new Date() },
    });
    return true;
  }

  // Sends up to `limit` waiting events, each in its own transaction.
  function publishPending({ limit = 20 } = {}) {
    return repeatUntilIdle(() => prisma.$transaction(publishNext, { timeout: 25000 }), limit);
  }

  return { publishPending };
}

module.exports = { recordAvailability, createOutboxPublisher };
