const { z } = require('zod');
const { verify } = require('../../shared/paymentContract');
const { changeState, ACTIVE_STATES } = require('./bookings');
const { createInventoryValidation } = require('../../shared/inventoryCounts');
const inventoryValidation = createInventoryValidation(z);

// A message that can never succeed. The consumer moves it to the dead-letter topic.
class EventError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const schema = z
  .object({
    id: z.uuid(),
    version: z.literal(1),
    type: z.enum([
      'payment.succeeded',
      'payment.failed',
      'payment.refunded',
      'payment.refund.failed',
    ]),
    occurredAt: z.iso.datetime({ offset: true }),
    signature: z.string(),
    data: z
      .object({
        bookingId: z.uuid(),
        attemptId: z.uuid(),
        commandId: z.uuid(),
        amountPaise: z.number().int().positive(),
        currency: z.literal('INR'),
        paymentReference: z.string().min(1).max(150).nullable(),
      })
      .strict(),
  })
  .strict();

// Rejects a payment event that does not belong to this booking, even though its signature is valid.
async function assertPaymentMatches(db, event, booking) {
  const value = event.data;
  if (
    !booking ||
    booking.amountPaise !== value.amountPaise ||
    booking.currency !== value.currency ||
    booking.attemptId !== value.attemptId
  ) {
    throw new EventError('PAYMENT_BOOKING_MISMATCH');
  }

  // Payment may only answer a command that we really sent.
  const isRefund = event.type.startsWith('payment.refund');
  const expectedCommandId = isRefund ? booking.refundCommandId : booking.paymentCommandId;
  if (
    value.commandId !== expectedCommandId ||
    !(await db.bookingOutboxEvent.findUnique({ where: { id: value.commandId } }))
  ) {
    throw new EventError('UNKNOWN_PAYMENT_COMMAND');
  }

  const reference = value.paymentReference;
  if (isRefund && (!reference || booking.paymentReference !== reference)) {
    throw new EventError('REFUND_REFERENCE_MISMATCH');
  }

  if (booking.paymentReference && reference && booking.paymentReference !== reference) {
    throw new EventError('PAYMENT_REFERENCE_MISMATCH');
  }

  if (
    reference &&
    (await db.booking.findFirst({
      where: { paymentReference: reference, id: { not: booking.id } },
    }))
  ) {
    throw new EventError('PAYMENT_REFERENCE_ALREADY_USED');
  }

  if (event.type === 'payment.succeeded' && !reference) {
    throw new EventError('MISSING_PAYMENT_REFERENCE');
  }
}

// Creates the handlers for messages from Payment and Inventory.
function createEventHandler({ prisma, config, now = () => new Date() }) {
  // Money arrived. Confirm the seats, or refund it if the booking was already being undone.
  async function applyPaymentSucceeded(db, booking, paymentReference) {
    if (['SUCCEEDED', 'REFUND_PENDING', 'REFUNDED'].includes(booking.paymentState)) return;

    const tooLate =
      booking.cancelRequested ||
      ['CANCELLED', 'FAILED', 'COMPENSATING', 'REFUND_PENDING'].includes(booking.state);

    await changeState(db, booking, tooLate ? 'COMPENSATING' : 'CONFIRMING', 'PAYMENT_SUCCEEDED', {
      paymentState: 'SUCCEEDED',
      paymentReference,
      nextAttemptAt: now(),
    });
  }

  // Updates the booking for one payment result. Results that no longer apply are ignored.
  async function applyPaymentEvent(db, booking, event) {
    if (event.type === 'payment.succeeded') {
      await applyPaymentSucceeded(db, booking, event.data.paymentReference);
    } else if (event.type === 'payment.failed' && booking.paymentState === 'PENDING') {
      await changeState(db, booking, 'COMPENSATING', 'PAYMENT_FAILED', {
        paymentState: 'FAILED',
        failureCode: 'PAYMENT_FAILED',
        nextAttemptAt: now(),
      });
    } else if (event.type === 'payment.refunded' && booking.paymentState === 'REFUND_PENDING') {
      await changeState(db, booking, 'CANCELLED', 'REFUND_CONFIRMED', {
        paymentState: 'REFUNDED',
        nextAttemptAt: now(),
      });
    } else if (
      event.type === 'payment.refund.failed' &&
      booking.paymentState === 'REFUND_PENDING'
    ) {
      await db.booking.update({
        where: { id: booking.id },
        data: { lastError: 'REFUND_RETRY_REQUIRED', nextAttemptAt: now() },
      });
    }
  }

  // Handles a message from Payment. Kafka can deliver a message twice, so the event ID is saved
  // in the same transaction as the change and a repeat is skipped.
  async function payment(input) {
    let event;
    try {
      event = schema.parse(input);
      if (!verify(event, config.paymentEventSecret)) throw new Error();
    } catch {
      throw new EventError('INVALID_PAYMENT_EVENT');
    }

    return prisma.$transaction(async (db) => {
      if (await db.processedEvent.findUnique({ where: { eventId: event.id } })) {
        return { status: 'duplicate' };
      }

      // Lock the booking so the saga and this handler cannot change it at the same time.
      const { bookingId } = event.data;
      await db.$queryRaw`SELECT id FROM bookings WHERE id=${bookingId}::uuid FOR UPDATE`;
      const booking = await db.booking.findUnique({ where: { id: bookingId } });

      await assertPaymentMatches(db, event, booking);
      await applyPaymentEvent(db, booking, event);
      await db.processedEvent.create({ data: { eventId: event.id, source: 'PAYMENT' } });
      return { status: 'processed' };
    });
  }

  // Handles a message from Inventory. Only a cancelled train matters here: its bookings are undone.
  async function inventory(input) {
    if (input?.version === 1) return; // Old event format, already replaced by version 2.
    let event;
    try {
      event = inventoryValidation.validateEvent(input);
    } catch {
      throw new EventError('INVALID_INVENTORY_EVENT');
    }

    return prisma.$transaction(async (db) => {
      if (await db.processedEvent.findUnique({ where: { eventId: event.id } })) {
        return { status: 'duplicate' };
      }

      if (event.data.status === 'CANCELLED') {
        const affected = await db.booking.findMany({
          where: { runId: event.data.runId, state: { in: ACTIVE_STATES } },
        });

        for (const { id } of affected) {
          // Read again after locking, because the saga may have moved the booking on.
          await db.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;
          const booking = await db.booking.findUnique({ where: { id } });
          if (!ACTIVE_STATES.includes(booking.state)) continue;
          await changeState(db, booking, 'COMPENSATING', 'RUN_CANCELLED', {
            cancelRequested: true,
            failureCode: 'RUN_CANCELLED',
            nextAttemptAt: now(),
          });
        }
      }

      await db.processedEvent.create({ data: { eventId: event.id, source: 'INVENTORY' } });
      return { status: 'processed' };
    });
  }

  return { payment, inventory };
}

module.exports = { createEventHandler, EventError };
