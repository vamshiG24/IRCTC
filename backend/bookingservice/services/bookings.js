const { z } = require('zod');
const { createHash, randomUUID } = require('node:crypto');
const { sign } = require('../../shared/paymentContract');
const ACTIVE_STATES = ['RESERVING', 'AWAITING_PAYMENT', 'CONFIRMING', 'CONFIRMED'];

// Builds an error that the API layer turns into this HTTP status.
const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode });

const createBody = z
  .object({
    runId: z.uuid(),
    fromSequence: z.number().int().min(1).max(199),
    toSequence: z.number().int().min(2).max(200),
    classCode: z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']),
    passengers: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(100),
            age: z.number().int().min(1).max(120),
            gender: z.enum(['MALE', 'FEMALE', 'OTHER']),
          })
          .strict(),
      )
      .min(1)
      .max(6),
    requestedSeatIds: z
      .array(z.uuid().transform((id) => id.toLowerCase()))
      .min(1)
      .max(6)
      .optional(),
  })
  .strict()
  .refine((value) => value.fromSequence < value.toSequence)
  .refine(
    (value) =>
      !value.requestedSeatIds ||
      (value.requestedSeatIds.length === value.passengers.length &&
        new Set(value.requestedSeatIds).size === value.passengers.length),
    'Select one distinct seat per passenger',
  );

// Queues the confirmed/cancelled email. The unique (booking, type) key stops duplicates.
async function queueStatusEmail(db, booking) {
  const type =
    booking.state === 'CONFIRMED' ? 'booking.confirmed.requested' : 'booking.cancelled.requested';

  await db.bookingNotificationJob.upsert({
    where: { bookingId_type: { bookingId: booking.id, type } },
    create: {
      bookingId: booking.id,
      userId: booking.userId,
      type,
      payload: {
        bookingId: booking.id,
        pnr: booking.pnr,
        state: booking.state,
        amountPaise: booking.amountPaise,
        currency: booking.currency,
        classCode: booking.classCode,
        journey: booking.journey,
        seats: booking.seats,
        passengerCount: booking.passengers.length,
        paymentState: booking.paymentState,
      },
    },
    update: {},
  });
}

// The only way a booking changes state. In the caller's transaction it also gives a confirmed
// booking its PNR, queues the email and records the change in the history table.
async function changeState(db, booking, state, reason, changes = {}) {
  const data = { ...changes, state, revision: { increment: 1 }, attempts: 0, lastError: null };
  if (state === 'CONFIRMED' && !booking.pnr) {
    const [next] = await db.$queryRaw`SELECT nextval('booking_pnr_sequence')::text AS pnr`;
    data.pnr = next.pnr;
  }

  const updated = await db.booking.update({ where: { id: booking.id }, data });
  if (booking.state === state) return updated;

  if (['CONFIRMED', 'CANCELLED'].includes(state)) await queueStatusEmail(db, updated);
  await db.bookingTransition.create({
    data: {
      bookingId: booking.id,
      fromState: booking.state,
      toState: state,
      reason,
      revision: updated.revision,
    },
  });
  return updated;
}

// Picks the fields a customer may see, leaving out internal ones such as the payment reference.
function publicBooking(row) {
  return {
    id: row.id,
    pnr: row.pnr,
    runId: row.runId,
    fromSequence: row.fromSequence,
    toSequence: row.toSequence,
    classCode: row.classCode,
    passengers: row.passengers,
    state: row.state,
    paymentState: row.paymentState,
    amountPaise: row.amountPaise,
    currency: row.currency,
    journey: row.journey,
    seats: row.seats,
    holdExpiresAt: row.holdExpiresAt,
    deadlineAt: row.deadlineAt,
    cancelRequested: row.cancelRequested,
    failureCode: row.failureCode,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Saves a signed command for Payment in the outbox table, in the same transaction as the booking
// change, so neither can be lost without the other. Asking again returns the saved command.
async function queuePaymentCommand(db, booking, type, config, now) {
  const { kind, id } = {
    'payment.requested': { kind: 'payment', id: booking.paymentCommandId },
    'payment.refund.requested': { kind: 'refund', id: booking.refundCommandId },
    'payment.cancel.requested': { kind: 'cancel', id: randomUUID() },
  }[type];

  const dedupeKey = booking.id + ':' + kind;
  const existing = await db.bookingOutboxEvent.findUnique({ where: { dedupeKey } });
  if (existing) return existing;

  const payDeadline = booking.holdExpiresAt || booking.deadlineAt;

  const event = sign(
    {
      id,
      version: 1,
      type,
      occurredAt: now.toISOString(),
      data: {
        bookingId: booking.id,
        attemptId: booking.attemptId,
        commandId: id,
        userId: booking.userId,
        amountPaise: booking.amountPaise,
        currency: booking.currency,
        paymentReference: booking.paymentReference,
        deadlineAt: kind === 'payment' ? payDeadline.toISOString() : null,
      },
    },
    config.paymentEventSecret,
  );

  return db.bookingOutboxEvent.create({
    data: { id, bookingId: booking.id, dedupeKey, payload: event },
  });
}

// Creates the customer-facing booking operations. `now` can be replaced so tests control the clock.
function createBookings({ prisma, config, now = () => new Date() }) {
  // True once a confirmed booking's train has left the boarding station.
  const hasDeparted = (booking) =>
    booking.state === 'CONFIRMED' && Date.parse(booking.journey.boardingAt) <= +now();

  // Creates a booking. Sending the same idempotency key again returns the first booking, so a
  // double click or network retry never books twice. The saga then does the slow work.
  async function create(userId, key, body) {
    z.uuid().parse(userId);
    z.uuid().parse(key);
    const value = createBody.parse(body);
    const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${userId + ':' + key},0))`;

      const existing = await db.booking.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
      });

      if (existing) {
        if (existing.requestHash !== hash) {
          throw httpError('Idempotency key was used for a different booking', 409);
        }

        return { data: publicBooking(existing), meta: { replayed: true } };
      }

      const row = await db.booking.create({
        data: {
          ...value,
          userId,
          idempotencyKey: key,
          requestHash: hash,
          deadlineAt: new Date(+now() + config.holdSeconds * 1000),
          nextAttemptAt: now(),
        },
      });

      return { data: publicBooking(row), meta: { replayed: false } };
    });
  }

  // Returns one booking. Someone else's booking looks the same as a missing one (404).
  async function get(userId, id) {
    z.uuid().parse(id);
    const row = await prisma.booking.findFirst({ where: { id, userId } });
    if (!row) throw httpError('Booking not found', 404);
    return { data: publicBooking(row) };
  }

  // Lists the user's bookings, newest first.
  async function list(userId, input) {
    const query = z
      .object({
        page: z.coerce.number().int().min(1).max(1000).default(1),
        limit: z.coerce.number().int().min(1).max(50).default(20),
      })
      .strict()
      .parse(input);
    const rows = await prisma.booking.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
      skip: (query.page - 1) * query.limit,
    });

    return { data: rows.map(publicBooking), pagination: query };
  }

  // Starts a cancellation. The revision check rejects a request based on an out-of-date screen.
  async function cancel(userId, id, body) {
    z.uuid().parse(id);
    const value = z.object({ expectedRevision: z.number().int().positive() }).strict().parse(body);
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;
      const row = await db.booking.findFirst({ where: { id, userId } });
      if (!row) throw httpError('Booking not found', 404);
      if (row.revision !== value.expectedRevision) {
        throw httpError('Revision conflict; fetch latest booking', 409);
      }

      if (['CANCELLED', 'FAILED'].includes(row.state)) return { data: publicBooking(row) };
      if (hasDeparted(row)) {
        throw httpError('This journey has already departed', 409);
      }

      const next = await changeState(db, row, 'COMPENSATING', 'USER_CANCELLED', {
        cancelRequested: true,
        failureCode: 'USER_CANCELLED',
        nextAttemptAt: now(),
      });

      return { data: publicBooking(next) };
    });
  }

  // Called when an account is deleted. Repeating it is safe; departed journeys are kept as history.
  async function cancelAllForUser(userId) {
    z.uuid().parse(userId);
    let cancelled = 0;

    const rows = await prisma.booking.findMany({
      where: { userId, state: { in: ACTIVE_STATES } },
      select: { id: true },
    });

    for (const { id } of rows) {
      await prisma.$transaction(
        async (db) => {
          await db.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;
          const row = await db.booking.findUnique({ where: { id } });
          if (!ACTIVE_STATES.includes(row.state) || hasDeparted(row)) {
            return;
          }

          await changeState(db, row, 'COMPENSATING', 'ACCOUNT_DELETED', {
            cancelRequested: true,
            failureCode: 'ACCOUNT_DELETED',
            nextAttemptAt: now(),
          });
          cancelled++;
        },
        { timeout: 10000 },
      );
    }

    return { cancelled };
  }

  // Returns the ticket, which exists only for a confirmed booking with a PNR.
  async function ticket(userId, id) {
    const result = await get(userId, id);
    if (result.data.state !== 'CONFIRMED' || !result.data.pnr) {
      throw httpError('Ticket is available only for a confirmed booking', 409);
    }

    return { demo: true, message: 'IRCTC Demo ticket. Not valid for travel.', data: result.data };
  }

  return { create, get, list, cancel, cancelAllForUser, ticket };
}

module.exports = { createBookings, changeState, queuePaymentCommand, publicBooking, ACTIVE_STATES };
