const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { randomInt } = require('node:crypto');
const { z } = require('zod');

const {
  buildMatrix,
  decodeMatrix,
  readCounts,
  createInventoryValidation,
} = require('../../shared/inventoryCounts');

describe('journey/class count matrices', () => {
  it('matches a direct distinct-seat calculation for every journey, including mixed holds and bookings', () => {
    for (let trial = 0; trial < 80; trial++) {
      const n = randomInt(2, 16);

      const seats = Array.from({ length: randomInt(1, 25) }, () => ({
        allocations: Array.from({ length: randomInt(0, 8) }, () => {
          const fromSequence = randomInt(1, n);
          return {
            fromSequence,
            toSequence: randomInt(fromSequence + 1, n + 1),
            status: randomInt(2) ? 'HELD' : 'BOOKED',
          };
        }),
      }));

      const buffer = decodeMatrix(buildMatrix(n, seats), n);
      for (let from = 1; from < n; from++) {
        for (let to = from + 1; to <= n; to++) {
          let locked = 0;
          let booked = 0;
          let occupied = 0;
          for (const seat of seats) {
            const overlaps = seat.allocations.filter(
              (row) => row.fromSequence < to && row.toSequence > from,
            );

            locked += Number(overlaps.some((row) => row.status === 'HELD'));
            booked += Number(overlaps.some((row) => row.status === 'BOOKED'));
            occupied += Number(overlaps.length > 0);
          }

          assert.deepEqual(readCounts(buffer, n, from, to, seats.length), {
            total: seats.length,
            locked,
            booked,
            occupied,
            available: seats.length - occupied,
          });
        }
      }
    }
  });
  it('supports the largest route and capacity without approaching the Kafka message limit', () => {
    const rows = Array.from({ length: 4800 }, () => ({
      allocations: [
        { fromSequence: 1, toSequence: 100, status: 'BOOKED' },
        { fromSequence: 100, toSequence: 200, status: 'HELD' },
      ],
    }));

    const counts = buildMatrix(200, rows);
    assert.ok(counts.length < 160000);
    assert.deepEqual(readCounts(decodeMatrix(counts, 200), 200, 1, 200, 4800), {
      total: 4800,
      locked: 4800,
      booked: 4800,
      occupied: 4800,
      available: 0,
    });
  });
  it('rejects corrupt, oversized, or inconsistent compressed matrices', () => {
    const validator = createInventoryValidation(z);
    assert.ok(validator.snapshot);
    assert.throws(() => decodeMatrix('corrupt', 3));
    assert.throws(() => readCounts(Buffer.alloc(18), 3, 3, 1, 1));
  });
});
