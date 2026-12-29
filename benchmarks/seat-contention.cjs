/* eslint-disable no-console */
// Reusable same-seat double-booking contention test for inventoryservice.
// Run against the live inventoryservice container (uses its Prisma client & DATABASE_URL):
//   PowerShell:
//     Get-Content -Raw benchmarks/seat-contention.cjs | docker compose exec -T inventoryservice node -
//   Bash / sh:
//     docker compose exec -T inventoryservice node - < benchmarks/seat-contention.cjs
// Optional env override (passed via docker compose exec -e CONCURRENCY=100):
//   CONCURRENCY (default: 100)

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const prisma = require('./config/prisma');
const { createHoldService } = require('./services/holds');

const CONCURRENCY = Math.max(2, Number(process.env.CONCURRENCY || 100));

// Finds the value below which a share of the results fall. p95 means 95% were at least this fast.
function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const index = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return Number(sortedValues[index].toFixed(2));
}

// Lets many buyers try to hold the same seat at once and checks that exactly one succeeds.
async function main() {
  const runId = randomUUID();
  const scheduleId = randomUUID();
  const trainId = randomUUID();
  const stationA = randomUUID();
  const stationB = randomUUID();
  const coachTypeId = randomUUID();
  const seatId = randomUUID();

  // Future departure so the run is open and well inside hold deadline bounds.
  const originDate = new Date('2032-06-15T00:00:00.000Z');
  const departureAt = new Date('2032-06-15T06:00:00.000Z');
  const arrivalAt = new Date('2032-06-15T10:00:00.000Z');
  const deadlineAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const holds = createHoldService({ prisma, holdSeconds: 300 });

  try {
    await prisma.trainRun.create({
      data: {
        id: runId,
        scheduleId,
        scheduleVersion: 1,
        originDate,
        trainId,
        trainNumber: '99999',
        trainName: 'Contention Test Express',
        originTimezone: 'Asia/Kolkata',
        departureAt,
        arrivalAt,
        status: 'OPEN',
        revision: 1,
      },
    });

    await prisma.runStop.createMany({
      data: [
        {
          runId,
          sequence: 1,
          stationId: stationA,
          code: 'CTA',
          name: 'Contention Origin',
          timezone: 'Asia/Kolkata',
          arrivalAt: null,
          departureAt,
          distanceMeters: 0,
        },
        {
          runId,
          sequence: 2,
          stationId: stationB,
          code: 'CTB',
          name: 'Contention Destination',
          timezone: 'Asia/Kolkata',
          arrivalAt,
          departureAt: null,
          distanceMeters: 250000,
        },
      ],
    });

    await prisma.runCoach.create({
      data: {
        runId,
        coachCode: 'S1',
        position: 1,
        coachTypeId,
        classCode: 'SL',
      },
    });

    await prisma.seatInventory.create({
      data: {
        id: seatId,
        runId,
        coachCode: 'S1',
        seatNumber: '1',
        seatType: 'LOWER',
        isBookable: true,
      },
    });

    const startedAt = performance.now();

    const outcomes = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, async () => {
        const bookingId = randomUUID();
        const userId = randomUUID();
        const t0 = performance.now();

        const result = await holds.create(bookingId, {
          userId,
          runId,
          fromSequence: 1,
          toSequence: 2,
          classCode: 'SL',
          quantity: 1,
          deadlineAt,
          requestedSeatIds: [seatId],
        });

        return { result, elapsedMs: performance.now() - t0 };
      }),
    );

    const totalWallMs = Number((performance.now() - startedAt).toFixed(2));

    const held = [];
    const rejected = [];
    const unexpected = [];
    const latencies = [];

    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') {
        latencies.push(outcome.value.elapsedMs);
        const { status, snapshot } = outcome.value.result;
        if (status === 'HELD') held.push(outcome.value.result);
        else if (status === 'REJECTED') rejected.push(snapshot?.reason || 'UNKNOWN');
        else unexpected.push({ status, snapshot });
      } else {
        unexpected.push({ error: outcome.reason?.message || String(outcome.reason) });
      }
    }

    latencies.sort((a, b) => a - b);

    const dbSeatAllocationsHeld = await prisma.seatAllocation.count({
      where: { runId, seatId, status: 'HELD' },
    });
    const dbInventoryHoldsHeld = await prisma.inventoryHold.count({
      where: { runId, status: 'HELD' },
    });

    const report = {
      concurrentRequests: CONCURRENCY,
      heldCount: held.length,
      rejectedCount: rejected.length,
      rejectionReasons: [...new Set(rejected)],
      unexpectedErrors: unexpected.length,
      dbSeatAllocationsHeld,
      dbInventoryHoldsHeld,
      doubleBookings: Math.max(0, dbSeatAllocationsHeld - 1),
      totalWallMs,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      maxMs: percentile(latencies, 100),
    };

    console.log(JSON.stringify(report, null, 2));

    if (
      report.heldCount !== 1 ||
      report.dbSeatAllocationsHeld !== 1 ||
      report.dbInventoryHoldsHeld !== 1 ||
      report.unexpectedErrors !== 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.seatAllocation.deleteMany({ where: { runId } });
    await prisma.inventoryHold.deleteMany({ where: { runId } });
    await prisma.inventoryOutboxEvent.deleteMany({ where: { runId } });
    await prisma.inventoryAuditLog.deleteMany({ where: { runId } });
    await prisma.seatInventory.deleteMany({ where: { runId } });
    await prisma.runCoach.deleteMany({ where: { runId } });
    await prisma.runStop.deleteMany({ where: { runId } });
    await prisma.trainRun.deleteMany({ where: { id: runId } });
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
