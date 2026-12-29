const { randomUUID, createHash } = require('node:crypto');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ENTITY_TYPES = ['STATION', 'TRAIN', 'ROUTE', 'SCHEDULE', 'COACH_TYPE', 'TRAIN_COMPOSITION'];
const MAX_CATALOG_EVENT_BYTES = 900000;

// Builds a catalogue event and rejects anything incomplete, so a bad event is never published.
function catalogEvent({
  id = randomUUID(),
  type,
  entityType,
  entityId,
  entityVersion,
  occurredAt = new Date().toISOString(),
  data,
}) {
  if (
    !UUID.test(id) ||
    !UUID.test(entityId) ||
    !ENTITY_TYPES.includes(entityType) ||
    !Number.isInteger(entityVersion) ||
    entityVersion < 1 ||
    typeof type !== 'string' ||
    !type ||
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data)
  ) {
    throw new Error('Invalid catalogue event');
  }

  const event = {
    id,
    version: 1,
    type,
    occurredAt,
    aggregate: { type: entityType, id: entityId, version: entityVersion },
    data,
  };

  if (Buffer.byteLength(JSON.stringify(event)) > MAX_CATALOG_EVENT_BYTES) {
    throw Object.assign(
      new Error('Catalogue snapshot is too large; reduce its stop or coach configuration'),
      { statusCode: 422 },
    );
  }

  return event;
}

// The Kafka message key. Events with the same key go to the same partition, which keeps changes to
// one item in order.
function catalogKey(event) {
  return event.aggregate.type + ':' + event.aggregate.id;
}

// Makes a repeatable ID from the item and its revision. Copying the same revision twice gives the
// same ID, so consumers can recognise the repeat.
function snapshotEventId(type, id, revision) {
  // RFC 4122 UUID v5, DNS namespace; no credentials or mutable state involved.
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');

  const hash = createHash('sha1')
    .update(namespace)
    .update('irctc/catalog-snapshot/' + type + '/' + id + '/' + revision)
    .digest();

  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  const value = hash.subarray(0, 16).toString('hex');
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    value.slice(12, 16),
    value.slice(16, 20),
    value.slice(20),
  ].join('-');
}

module.exports = {
  catalogEvent,
  catalogKey,
  snapshotEventId,
  ENTITY_TYPES,
  MAX_CATALOG_EVENT_BYTES,
};
