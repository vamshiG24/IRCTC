/* eslint-disable no-console */
// Measures how fast different seats can be held at once, on one train or on many.
// Each buyer wants their own seat, so nobody should be refused.
// Run it like seat-contention.cjs, inside the inventoryservice container:
//     docker compose exec -T -e TRAINS=10 -e BUYERS=200 inventoryservice node - < benchmarks/many-trains.cjs
// Optional settings: TRAINS (default 10) and BUYERS (default 200, at most 1,000 per train).
// The made-up trains are deleted at the end.

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const prisma = require('./config/prisma');
const { createHoldService } = require('./services/holds');

const TRAINS = Math.max(1, Number(process.env.TRAINS || 10));
const BUYERS = Math.max(1, Number(process.env.BUYERS || 200));
const COACHES = 10;
const SEATS_PER_COACH = 100;
const DEPARTURE = new Date('2032-06-15T06:00:00.000Z');
const ARRIVAL = new Date('2032-06-15T10:00:00.000Z');

// Creates one made-up train with 1,000 free seats and returns its ID and seat IDs.
async function createTrain(runId, number) {
  await prisma.trainRun.create({
    data: {
      id: runId,
      scheduleId: randomUUID(),
      scheduleVersion: 1,
      originDate: new Date('2032-06-15T00:00:00.000Z'),
      trainId: randomUUID(),
      trainNumber: String(90000 + number),
      trainName: 'Benchmark Express',
      originTimezone: 'Asia/Kolkata',
      departureAt: DEPARTURE,
      arrivalAt: ARRIVAL,
      status: 'OPEN',
      revision: 1,
    },
  });

  const stop = { runId, timezone: 'Asia/Kolkata', arrivalAt: null, departureAt: null };
  await prisma.runStop.createMany({
    data: [
      { ...stop, sequence: 1, stationId: randomUUID(), code: 'BMA', name: 'Benchmark Origin' },
      { ...stop, sequence: 2, stationId: randomUUID(), code: 'BMB', name: 'Benchmark End' },
    ].map((row, index) => ({
      ...row,
      distanceMeters: index * 250000,
      ...(index ? { arrivalAt: ARRIVAL } : { departureAt: DEPARTURE }),
    })),
  });

  const coachTypeId = randomUUID();
  const coaches = Array.from({ length: COACHES }, (_, index) => ({
    runId,
    coachCode: `S${index + 1}`,
    position: index + 1,
    coachTypeId,
    classCode: 'SL',
  }));
  await prisma.runCoach.createMany({ data: coaches });

  const seats = coaches.flatMap(({ coachCode }) =>
    Array.from({ length: SEATS_PER_COACH }, (_, index) => ({
      id: randomUUID(),
      runId,
      coachCode,
      seatNumber: String(index + 1),
      seatType: 'LOWER',
      isBookable: true,
    })),
  );
  await prisma.seatInventory.createMany({ data: seats });
  return { runId, seatIds: seats.map((seat) => seat.id) };
}

// Deletes the made-up trains and everything that points to them.
async function deleteTrains(runIds) {
  const where = { runId: { in: runIds } };
  await prisma.seatAllocation.deleteMany({ where });
  await prisma.inventoryHold.deleteMany({ where });
  await prisma.inventoryOutboxEvent.deleteMany({ where });
  await prisma.seatInventory.deleteMany({ where });
  await prisma.runCoach.deleteMany({ where });
  await prisma.runStop.deleteMany({ where });
  await prisma.trainRun.deleteMany({ where: { id: { in: runIds } } });
}

// Lets every buyer hold their own seat at the same moment and prints the speed.
async function main() {
  if (BUYERS > TRAINS * COACHES * SEATS_PER_COACH) throw new Error('Not enough seats for BUYERS');
  const holds = createHoldService({ prisma, holdSeconds: 300 });
  const runIds = Array.from({ length: TRAINS }, () => randomUUID());

  try {
    const trains = [];
    for (const [index, runId] of runIds.entries()) trains.push(await createTrain(runId, index));

    const deadlineAt = new Date(Date.now() + 600000).toISOString();
    const startedAt = performance.now();

    const outcomes = await Promise.allSettled(
      Array.from({ length: BUYERS }, (_, buyer) => {
        const train = trains[buyer % TRAINS];
        return holds.create(randomUUID(), {
          userId: randomUUID(),
          runId: train.runId,
          fromSequence: 1,
          toSequence: 2,
          classCode: 'SL',
          quantity: 1,
          deadlineAt,
          requestedSeatIds: [train.seatIds[Math.floor(buyer / TRAINS)]],
        });
      }),
    );
    const seconds = (performance.now() - startedAt) / 1000;

    const held = outcomes.filter((row) => row.value?.status === 'HELD').length;
    const errors = outcomes.filter((row) => row.status === 'rejected');
    const active = await prisma.seatAllocation.findMany({
      where: { runId: { in: runIds }, status: { in: ['HELD', 'BOOKED'] } },
      select: { seatId: true },
    });

    console.log(
      JSON.stringify({
        trains: TRAINS,
        buyers: BUYERS,
        held,
        refused: BUYERS - held - errors.length,
        errors: errors.length,
        doubleBookings: active.length - new Set(active.map((row) => row.seatId)).size,
        seconds: Number(seconds.toFixed(2)),
        holdsPerSecond: Math.round(held / seconds),
        errorReasons: [...new Set(errors.map((row) => row.reason.message.trim().slice(-80)))],
      }),
    );
    if (held !== BUYERS) process.exitCode = 1;
  } finally {
    await deleteTrains(runIds);
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
