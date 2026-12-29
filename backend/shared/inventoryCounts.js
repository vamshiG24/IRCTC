// Rows are all pairs (1,2),(1,3),...,(2,3),... . Each pair has three
// little-endian uint16 counts: locked, booked, occupied (the distinct union).
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const ENCODING = 'triangular-u16le-deflate-v1';

// The number of possible journeys between n stops. For example, 4 stops give 6 journeys.
const pairCount = (n) => (n * (n - 1)) / 2;

// Finds where one journey is stored. All journeys sit in one flat list (1-2, 1-3, 1-4, 2-3 and so
// on), and each takes 6 bytes: three counts of 2 bytes.
function pairOffset(n, from, to) {
  if (
    !Number.isInteger(n) ||
    n < 2 ||
    n > 200 ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 1 ||
    to > n ||
    to <= from
  ) {
    throw new Error('Invalid inventory segment');
  }

  return ((from - 1) * n - ((from - 1) * from) / 2 + (to - from - 1)) * 6;
}

// Reads the counts for one journey. This is one direct lookup, however many seats the train has.
function readCounts(buffer, n, from, to, total) {
  const offset = pairOffset(n, from, to);
  const locked = buffer.readUInt16LE(offset);
  const booked = buffer.readUInt16LE(offset + 2);
  const occupied = buffer.readUInt16LE(offset + 4);
  return { total, locked, booked, occupied, available: total - occupied };
}

// Counts seats for every possible journey in advance, so a search never scans seats. For each seat
// it finds the first taken part after each boarding stop: every journey that reaches that part is
// affected. Marking the start of that range and adding up afterwards is faster than updating every
// journey one by one.
function buildMatrix(n, seats) {
  const stride = n + 1;
  const diffs = Array.from({ length: 3 }, () => new Int32Array(n * stride));
  for (const seat of seats) {
    const masks = Array.from({ length: 3 }, () => new Uint8Array(n));
    for (const allocation of seat.allocations) {
      const kind = allocation.status === 'HELD' ? 0 : 1;
      for (let edge = allocation.fromSequence; edge < allocation.toSequence; edge++) {
        masks[kind][edge] = 1;
        masks[2][edge] = 1;
      }
    }

    for (let kind = 0; kind < 3; kind++) {
      let next = n;
      for (let from = n - 1; from >= 1; from--) {
        if (masks[kind][from]) next = from;
        if (next < n) diffs[kind][(from - 1) * stride + next + 1]++;
      }
    }
  }

  const buffer = Buffer.alloc(pairCount(n) * 6);
  let offset = 0;
  for (let from = 1; from < n; from++) {
    const values = [0, 0, 0];
    for (let to = from + 1; to <= n; to++) {
      for (let kind = 0; kind < 3; kind++) {
        values[kind] += diffs[kind][(from - 1) * stride + to];
        buffer.writeUInt16LE(values[kind], offset);
        offset += 2;
      }
    }
  }

  return deflateRawSync(buffer).toString('base64');
}

// Unpacks the compressed counts. The size limit stops a bad message from using too much memory.
function decodeMatrix(value, n) {
  return inflateRawSync(Buffer.from(value, 'base64'), { maxOutputLength: pairCount(n) * 6 });
}

// Builds the rules for seat count events. `z` is passed in, because this shared folder has no
// packages.
function createInventoryValidation(z) {
  const iso = z.iso.datetime({ offset: true });
  const revision = z.number().int().positive().max(2147483647);

  const stop = z
    .object({
      sequence: z.number().int().min(1).max(200),
      arrivalAt: iso.nullable(),
      departureAt: iso.nullable(),
    })
    .strict();
  const snapshot = z
    .object({
      runId: z.uuid(),
      scheduleId: z.uuid(),
      originDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .refine((value) => {
          const date = new Date(value + 'T00:00:00Z');
          return (
            value.slice(0, 4) !== '0000' &&
            Number.isFinite(+date) &&
            date.toISOString().slice(0, 10) === value
          );
        }),
      revision,
      classCode: z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']),
      status: z.enum(['OPEN', 'SUSPENDED', 'CANCELLED']),
      asOf: iso,
      validUntil: iso.nullable(),
      stopCount: z.number().int().min(2).max(200),
      total: z.number().int().min(0).max(4800),
      encoding: z.literal(ENCODING),
      counts: z.string().max(160000),
      stops: z.array(stop).min(2).max(200),
    })
    .strict()
    .superRefine((value, ctx) => {
      // Adds one validation problem to the result.
      const invalid = () =>
        ctx.addIssue({ code: 'custom', message: 'Invalid inventory count matrix' });

      const compressed = Buffer.from(value.counts, 'base64');
      let buffer;
      try {
        buffer = decodeMatrix(value.counts, value.stopCount);
      } catch {
        return invalid();
      }

      if (
        compressed.toString('base64') !== value.counts ||
        buffer.length !== pairCount(value.stopCount) * 6
      ) {
        return invalid();
      }

      if (
        value.stops.length !== value.stopCount ||
        value.stops.some((row, index) => row.sequence !== index + 1) ||
        value.stops[0].arrivalAt !== null ||
        value.stops.at(-1).departureAt !== null
      ) {
        return invalid();
      }

      let previous = -Infinity;
      for (let index = 0; index < value.stops.length; index++) {
        const row = value.stops[index];
        if ((index > 0 && !row.arrivalAt) || (index < value.stops.length - 1 && !row.departureAt)) {
          return invalid();
        }

        if (row.arrivalAt && Date.parse(row.arrivalAt) < previous) return invalid();
        if (
          row.departureAt &&
          Date.parse(row.departureAt) < Date.parse(row.arrivalAt || row.departureAt)
        ) {
          return invalid();
        }

        previous = Date.parse(row.departureAt || row.arrivalAt);
      }

      if (value.validUntil && Date.parse(value.validUntil) <= Date.parse(value.asOf)) {
        return invalid();
      }

      for (let offset = 0; offset < buffer.length; offset += 6) {
        const held = buffer.readUInt16LE(offset);
        const booked = buffer.readUInt16LE(offset + 2);
        const occupied = buffer.readUInt16LE(offset + 4);

        if (
          occupied > value.total ||
          held > occupied ||
          booked > occupied ||
          occupied > held + booked
        ) {
          return invalid();
        }
      }
    });

  // An event that will never be valid, so retrying it is pointless.
  class InventoryError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }

  const envelope = z
    .object({
      id: z.uuid(),
      version: z.literal(2),
      type: z.literal('seat.availability.updated'),
      occurredAt: iso,
      aggregate: z
        .object({ type: z.literal('TRAIN_RUN'), id: z.uuid(), version: revision })
        .strict(),
      data: snapshot,
    })
    .strict();

  // Checks a whole event, including that its run, revision and time match the data inside.
  function validateEvent(input) {
    try {
      const event = envelope.parse(input);
      if (
        event.aggregate.id !== event.data.runId ||
        event.aggregate.version !== event.data.revision ||
        event.occurredAt !== event.data.asOf
      ) {
        throw new Error();
      }

      return event;
    } catch {
      throw new InventoryError('INVALID_INVENTORY_EVENT');
    }
  }

  return { snapshot, validateEvent, InventoryError };
}

module.exports = {
  ENCODING,
  pairCount,
  pairOffset,
  readCounts,
  buildMatrix,
  decodeMatrix,
  createInventoryValidation,
};
