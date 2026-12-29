const { z } = require('zod');
const { createReliableConsumer } = require('../../shared/kafkaConsumer');
const { InventoryError, validateEvent } = require('../services/inventoryProjection');

// The first version of this event carried counts for the full route only.
const legacyEvent = z
  .object({
    id: z.uuid(),
    version: z.literal(1),
    type: z.literal('seat.availability.updated'),
    aggregate: z.object({
      type: z.literal('TRAIN_RUN'),
      id: z.uuid(),
      version: z.number().int().positive(),
    }),
  })
  .passthrough();

// Listens for seat count changes, so search results can show availability.
function createInventoryConsumer({ kafka, config, projection, pool, logger }) {
  // Marks an old event as seen without using its counts. They cannot answer questions
  // about part of a route; the snapshot sync supplies the correct numbers instead.
  async function skipLegacyEvent(input) {
    const event = legacyEvent.safeParse(input);
    if (!event.success) throw new InventoryError('INVALID_LEGACY_INVENTORY_EVENT');
    await pool.query(
      `INSERT INTO processed_inventory_events(event_id, run_id, source_revision, status)
       VALUES($1, $2, $3, 'legacy') ON CONFLICT DO NOTHING`,
      [input.id, input.aggregate.id, input.aggregate.version],
    );
  }

  // Sends each event to the right place for its version.
  async function handle(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new InventoryError('INVALID_INVENTORY_EVENT');
    }

    if (input.version === 1) await skipLegacyEvent(input);
    else await projection.apply(validateEvent(input));
  }

  return createReliableConsumer({
    kafka,
    logger,
    groupId: config.inventoryGroupId,
    topics: [config.inventoryTopic],
    dlqTopic: config.inventoryDlqTopic,
    PermanentError: InventoryError,
    errorCodes: { message: 'INVALID_INVENTORY_MESSAGE', json: 'INVALID_INVENTORY_JSON' },
    logMessages: {
      retry: 'Inventory projection temporarily unavailable',
      deadLetter: 'Inventory event moved to search dead-letter topic',
    },
    handle,
  });
}

module.exports = { createInventoryConsumer };
