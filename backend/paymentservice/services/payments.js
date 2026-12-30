const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { verify, sign } = require('../../shared/paymentContract');
const { createProvider, verifyCheckout: verifyCheckoutSignature } = require('./provider');

const MINUTE_MS = 60000;
const RETRY_MS = 5000;

// Every status in which the customer's money has been collected at some point.
const CAPTURED_STATUSES = ['PAID', 'REFUND_PENDING', 'REFUND_PAUSED', 'REFUNDED'];

// Builds an error that the API layer turns into this HTTP status.
const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode });

// A message that can never succeed. The consumer moves it to the dead-letter topic.
class PaymentError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// The only shape of command accepted from Booking.
const commandSchema = z
  .object({
    id: z.uuid(),
    version: z.literal(1),
    type: z.enum(['payment.requested', 'payment.cancel.requested', 'payment.refund.requested']),
    occurredAt: z.iso.datetime({ offset: true }),
    signature: z.string(),
    data: z
      .object({
        bookingId: z.uuid(),
        attemptId: z.uuid(),
        commandId: z.uuid(),
        userId: z.uuid(),
        amountPaise: z.number().int().min(100).max(2147483647),
        currency: z.literal('INR'),
        paymentReference: z.string().nullable(),
        deadlineAt: z.iso.datetime({ offset: true }).nullable(),
      })
      .strict(),
  })
  .strict();

// Creates all payment operations. `provider` and `now` can be replaced in tests.
function createPayments({
  prisma,
  config,
  provider = createProvider(config),
  now = () => new Date(),
  logger = { warn() {} },
}) {
  // Returns a time the given number of milliseconds from now.
  const after = (milliseconds) => new Date(+now() + milliseconds);

  // Locks one payment until the transaction ends and returns its latest data.
  async function lockPayment(db, attemptId) {
    await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${attemptId}::uuid FOR UPDATE`;
    return db.payment.findUnique({ where: { attemptId } });
  }

  // Saves a signed result for Booking in the outbox, together with the payment change itself.
  async function queueResult(db, row, type) {
    const dedupeKey = row.attemptId + ':' + type;
    const id = randomUUID();

    const event = sign(
      {
        id,
        version: 1,
        type,
        occurredAt: now().toISOString(),
        data: {
          bookingId: row.bookingId,
          attemptId: row.attemptId,
          commandId: type.startsWith('payment.refund') ? row.refundCommandId : row.commandId,
          amountPaise: row.amountPaise,
          currency: row.currency,
          paymentReference: row.paymentReference,
        },
      },
      config.paymentEventSecret,
    );

    await db.paymentOutbox.upsert({
      where: { dedupeKey },
      create: { id, dedupeKey, bookingId: row.bookingId, payload: event },
      update: {},
    });
  }

  // Creates the payment for a booking. The background worker then opens the order.
  async function startPayment(db, event, existing) {
    const value = event.data;
    if (!value.deadlineAt) throw new PaymentError('MISSING_PAYMENT_DEADLINE');
    if (existing) {
      if (existing.commandId !== event.id) throw new PaymentError('PAYMENT_ATTEMPT_ALREADY_EXISTS');
      return;
    }

    // Messages can arrive out of order, so check whether a cancellation got here first.
    const cancelRequest = await db.paymentInbox.findFirst({
      where: { bookingId: value.bookingId, type: 'payment.cancel.requested' },
    });

    await db.payment.create({
      data: {
        attemptId: value.attemptId,
        bookingId: value.bookingId,
        userId: value.userId,
        commandId: event.id,
        amountPaise: value.amountPaise,
        currency: value.currency,
        deadlineAt: new Date(value.deadlineAt),
        mode: config.mode,
        cancelled: Boolean(cancelRequest),
      },
    });
  }

  // Marks a payment as no longer wanted. The worker closes it if nobody has paid.
  async function cancelPayment(db, row) {
    if (!row) return;
    await db.payment.update({
      where: { attemptId: row.attemptId },
      data: { cancelled: true, nextAttemptAt: now() },
    });
  }

  // Marks a collected payment for refund, making sure it is refunded only once.
  async function startRefund(db, event, row) {
    if (
      !row?.paymentReference ||
      row.paymentReference !== event.data.paymentReference ||
      !CAPTURED_STATUSES.includes(row.status)
    ) {
      throw new PaymentError('REFUND_PAYMENT_MISMATCH');
    }

    if (row.refundCommandId && row.refundCommandId !== event.id) {
      throw new PaymentError('REFUND_ALREADY_REQUESTED');
    }

    const keepStatus = ['REFUNDED', 'REFUND_PAUSED'].includes(row.status);
    await db.payment.update({
      where: { attemptId: row.attemptId },
      data: {
        refundCommandId: event.id,
        status: keepStatus ? row.status : 'REFUND_PENDING',
        nextAttemptAt: now(),
      },
    });
  }

  // Handles a command from Booking. The inbox remembers command IDs, so repeats do nothing.
  async function handle(input) {
    let event;
    try {
      event = commandSchema.parse(input);
      if (event.id !== event.data.commandId || !verify(event, config.paymentEventSecret)) {
        throw new Error();
      }
    } catch {
      throw new PaymentError('INVALID_PAYMENT_COMMAND');
    }

    return prisma.$transaction(async (db) => {
      const value = event.data;
      await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${value.bookingId},0))`;
      if (await db.paymentInbox.findUnique({ where: { id: event.id } })) return;
      const row = await db.payment.findUnique({ where: { bookingId: value.bookingId } });
      if (row && row.mode !== config.mode) {
        throw new Error('Payment mode differs from its persisted adapter');
      }

      if (
        row &&
        (row.attemptId !== value.attemptId ||
          row.userId !== value.userId ||
          row.amountPaise !== value.amountPaise ||
          row.currency !== value.currency)
      ) {
        throw new PaymentError('PAYMENT_COMMAND_CONFLICT');
      }

      if (event.type === 'payment.requested') await startPayment(db, event, row);
      else if (event.type === 'payment.cancel.requested') await cancelPayment(db, row);
      else await startRefund(db, event, row);

      await db.paymentInbox.create({
        data: { id: event.id, bookingId: value.bookingId, type: event.type },
      });
    });
  }

  // Records that the money was collected and tells Booking. Repeats for one payment do nothing.
  async function recordCapture(db, row, reference) {
    if (row.paymentReference && row.paymentReference !== reference) {
      throw new PaymentError('MULTIPLE_CAPTURE_REFERENCES');
    }

    if (CAPTURED_STATUSES.includes(row.status)) return;

    const paid = await db.payment.update({
      where: { attemptId: row.attemptId },
      data: { status: 'PAID', paymentReference: reference },
    });

    await queueResult(db, paid, 'payment.succeeded');
  }

  // Lets an operator pause or resume a refund that has not finished.
  async function setRefundPaused(id, paused) {
    z.uuid().parse(id);
    z.boolean().parse(paused);
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT attempt_id FROM payments WHERE booking_id=${id}::uuid FOR UPDATE`;
      const row = await db.payment.findUnique({ where: { bookingId: id } });
      if (!row) throw httpError('Payment not found', 404);
      if (!['REFUND_PENDING', 'REFUND_PAUSED'].includes(row.status)) {
        throw httpError('Only a pending refund can be paused or resumed', 409);
      }

      const status = paused ? 'REFUND_PAUSED' : 'REFUND_PENDING';
      if (row.status !== status) {
        await db.payment.update({
          where: { attemptId: row.attemptId },
          data: {
            status,
            lastError: paused ? 'REFUND_PAUSED_BY_OPERATOR' : null,
            nextAttemptAt: now(),
          },
        });
      }

      return { bookingId: id, status };
    });
  }

  // Pretends to pay, or to fail, without real money. Works only in MOCK mode.
  async function simulate(userId, id, outcome) {
    if (config.mode !== 'MOCK') {
      throw httpError('Mock payments disabled', 404);
    }

    z.uuid().parse(id);
    z.enum(['success', 'failure']).parse(outcome);
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT attempt_id FROM payments WHERE booking_id=${id}::uuid FOR UPDATE`;
      const row = await db.payment.findFirst({ where: { bookingId: id, userId } });
      if (!row) throw httpError('Payment not found', 404);
      if (
        row.mode !== 'MOCK' ||
        row.status !== 'READY' ||
        row.cancelled ||
        row.deadlineAt <= now()
      ) {
        throw httpError('Payment is not payable', 409);
      }

      if (outcome === 'success') {
        await recordCapture(db, row, 'pay_mock_' + row.attemptId);
      } else {
        const failed = await db.payment.update({
          where: { attemptId: row.attemptId },
          data: { status: 'FAILED' },
        });

        await queueResult(db, failed, 'payment.failed');
      }

      return { simulated: true, mode: 'MOCK' };
    });
  }

  // Shared by the browser callback and the Razorpay webhook. Both can arrive for one payment,
  // so both lock the same row and record the capture only once.
  async function acceptProviderPayment(payment, paymentId, { inboxId, type, bookingId, userId }) {
    if (!payment.order_id) throw new Error('Missing provider order');
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${inboxId},0))`;
      await db.$queryRaw`SELECT attempt_id FROM payments WHERE order_id=${payment.order_id} FOR UPDATE`;
      const row = await db.payment.findUnique({ where: { orderId: payment.order_id } });
      if (!row) throw new Error('Provider order needs reconciliation');
      if (bookingId && (row.bookingId !== bookingId || row.userId !== userId)) {
        throw httpError('Payment does not match this booking', 409);
      }

      if (row.mode !== 'RAZORPAY_TEST') throw new PaymentError('PROVIDER_MODE_MISMATCH');
      if (
        payment.id !== paymentId ||
        payment.amount !== row.amountPaise ||
        payment.currency !== row.currency
      ) {
        throw new PaymentError('PROVIDER_AMOUNT_MISMATCH');
      }

      const known = await db.paymentInbox.findUnique({ where: { id: inboxId } });
      if (!known && payment.status === 'captured' && payment.captured === true) {
        await recordCapture(db, row, payment.id);
      }

      // Pending callbacks remain retryable with the same signature after capture.
      if (
        !known &&
        (type === 'razorpay.webhook' ||
          (payment.status === 'captured' && payment.captured === true))
      ) {
        await db.paymentInbox.create({ data: { id: inboxId, bookingId: row.bookingId, type } });
      }

      const current = await db.payment.findUnique({ where: { attemptId: row.attemptId } });
      return {
        verified:
          CAPTURED_STATUSES.includes(current.status) && current.paymentReference === paymentId,
        status: current.status,
      };
    });
  }

  // Checks the result the browser sends after Razorpay checkout. The browser is never trusted:
  // the signature is verified and the payment is fetched from Razorpay again.
  async function verifyCheckout(userId, id, body) {
    if (config.mode !== 'RAZORPAY_TEST') {
      throw httpError('Razorpay checkout verification is disabled', 404);
    }

    z.uuid().parse(id);
    z.uuid().parse(userId);

    const value = z
      .object({
        razorpay_order_id: z
          .string()
          .regex(/^order_[a-zA-Z0-9]+$/)
          .max(100),
        razorpay_payment_id: z
          .string()
          .regex(/^pay_[a-zA-Z0-9]+$/)
          .max(100),
        razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(body);

    const row = await prisma.payment.findFirst({ where: { bookingId: id, userId } });
    if (!row) throw httpError('Payment not found', 404);
    if (row.mode !== 'RAZORPAY_TEST' || !row.orderId || row.orderId !== value.razorpay_order_id) {
      throw httpError('Payment order does not match this booking', 409);
    }

    if (
      !verifyCheckoutSignature(
        row.orderId,
        value.razorpay_payment_id,
        value.razorpay_signature,
        config.keySecret,
      )
    ) {
      throw httpError('Invalid checkout signature', 400);
    }

    if (row.paymentReference && row.paymentReference !== value.razorpay_payment_id) {
      throw httpError('A different payment was already recorded for this booking', 409);
    }

    if (CAPTURED_STATUSES.includes(row.status)) {
      return { verified: true, status: row.status };
    }

    const payment = await provider.payment(value.razorpay_payment_id);
    // Bind fetched evidence to the server-owned order before opening the transaction.
    if (payment.order_id !== row.orderId) {
      throw httpError('Provider payment belongs to a different order', 409);
    }

    return acceptProviderPayment(payment, value.razorpay_payment_id, {
      bookingId: id,
      userId,
      inboxId: 'callback:' + value.razorpay_payment_id,
      type: 'razorpay.callback',
    });
  }

  // Handles Razorpay's server-to-server message, which works even if the user closed the browser.
  async function webhook(input, eventId) {
    const paymentId = input.payload?.payment?.entity?.id;
    if (!paymentId) return;
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(eventId || '')) {
      throw httpError('Invalid provider event ID', 400);
    }

    const inboxId = 'webhook:' + eventId;
    if (await prisma.paymentInbox.findUnique({ where: { id: inboxId } })) return;
    return acceptProviderPayment(await provider.payment(paymentId), paymentId, {
      inboxId,
      type: 'razorpay.webhook',
    });
  }

  // Lets an operator link an order when Razorpay's reply was lost and we cannot tell if it exists.
  async function reconcile(attemptId, orderId) {
    if (config.mode !== 'RAZORPAY_TEST') {
      throw httpError('Test provider disabled', 404);
    }

    z.uuid().parse(attemptId);
    z.string()
      .regex(/^order_[a-zA-Z0-9]+$/)
      .parse(orderId);
    const order = await provider.getOrder(orderId);
    return prisma.$transaction(async (db) => {
      await db.$queryRaw`SELECT attempt_id FROM payments WHERE attempt_id=${attemptId}::uuid FOR UPDATE`;
      const row = await db.payment.findUnique({ where: { attemptId } });
      if (
        !row ||
        row.mode !== 'RAZORPAY_TEST' ||
        !['CREATING', 'RECONCILIATION_REQUIRED'].includes(row.status)
      ) {
        throw httpError('No ambiguous order to reconcile', 409);
      }

      if (
        order.receipt !== row.attemptId ||
        order.amount !== row.amountPaise ||
        order.currency !== row.currency ||
        order.notes?.bookingId !== row.bookingId
      ) {
        throw httpError('Order does not match booking', 409);
      }

      await db.payment.update({
        where: { attemptId },
        data: { orderId, status: 'READY', lastError: null, nextAttemptAt: now() },
      });
      return { reconciled: true };
    });
  }

  // Closes a payment that was cancelled or not paid in time, and tells Booking.
  async function failPayment(db, attemptId) {
    const failed = await db.payment.update({ where: { attemptId }, data: { status: 'FAILED' } });
    await queueResult(db, failed, 'payment.failed');
  }

  // True when a payment should no longer be accepted.
  const isClosed = (row) => row.cancelled || row.deadlineAt <= now();

  // Claims a NEW payment so only one worker opens its order. Returns whether it was claimed.
  function claimNewPayment(attemptId) {
    return prisma.$transaction(async (db) => {
      const current = await lockPayment(db, attemptId);
      if (current.status !== 'NEW') return false;
      if (isClosed(current)) {
        await failPayment(db, attemptId);
        return false;
      }

      const mockOrder = {
        status: 'READY',
        orderId: 'order_mock_' + attemptId,
        nextAttemptAt: after(MINUTE_MS / 2),
      };

      const creatingOrder = { status: 'CREATING', nextAttemptAt: after(MINUTE_MS) };
      await db.payment.update({
        where: { attemptId },
        data: config.mode === 'MOCK' ? mockOrder : creatingOrder,
      });
      return true;
    });
  }

  // Asks for a manual check, because an order may or may not exist at Razorpay.
  // Creating another one automatically could charge the customer twice.
  async function requireReconciliation(where) {
    await prisma.payment.updateMany({
      where: { ...where, status: 'CREATING' },
      data: { status: 'RECONCILIATION_REQUIRED', lastError: 'ORDER_CREATE_UNKNOWN' },
    });
  }

  // NEW: opens the order. The call to Razorpay runs outside any database transaction.
  async function openOrder(row) {
    const claimed = await claimNewPayment(row.attemptId);
    if (!claimed || config.mode !== 'RAZORPAY_TEST') return;

    try {
      const order = await provider.order(row);
      if (
        !order.id ||
        order.receipt !== row.attemptId ||
        order.amount !== row.amountPaise ||
        order.currency !== row.currency
      ) {
        throw new Error('Order does not match the payment');
      }

      await prisma.payment.updateMany({
        where: { attemptId: row.attemptId, status: 'CREATING' },
        data: { orderId: order.id, status: 'READY', nextAttemptAt: now() },
      });
    } catch (error) {
      // Our own messages and network codes only, so no key or customer detail reaches the log.
      logger.warn('Razorpay order was not confirmed', {
        attemptId: row.attemptId,
        reason: error.message,
        code: error.cause?.code,
      });
      await requireReconciliation({ attemptId: row.attemptId });
    }
  }

  // READY: waits for the customer, and closes the payment once it is cancelled or too late.
  async function closeIfUnpaid(row) {
    await prisma.$transaction(async (db) => {
      const current = await lockPayment(db, row.attemptId);
      if (current.status !== 'READY') return;
      if (isClosed(current)) {
        await failPayment(db, row.attemptId);
        return;
      }

      await db.payment.update({
        where: { attemptId: row.attemptId },
        data: { nextAttemptAt: after(MINUTE_MS / 2) },
      });
    });
  }

  // Asks for the refund, or for its progress if it was already requested.
  function requestRefund(row) {
    if (config.mode === 'MOCK') {
      return {
        id: 'rfnd_mock_' + row.refundCommandId,
        status: 'processed',
        amount: row.amountPaise,
        payment_id: row.paymentReference,
      };
    }

    return row.refundId ? provider.refundStatus(row.refundId) : provider.refund(row);
  }

  // REFUND_PENDING: refunds the money and tells Booking when it is complete. Errors are retried.
  async function processRefund(row) {
    try {
      const refund = await requestRefund(row);
      if (
        !refund.id ||
        refund.amount !== row.amountPaise ||
        refund.payment_id !== row.paymentReference ||
        refund.status === 'failed'
      ) {
        throw new Error('Refund does not match the payment');
      }

      await prisma.$transaction(async (db) => {
        const current = await lockPayment(db, row.attemptId);
        if (!['REFUND_PENDING', 'REFUND_PAUSED'].includes(current.status)) return;

        const updated = await db.payment.update({
          where: { attemptId: row.attemptId },
          data: {
            refundId: refund.id,
            status: refund.status === 'processed' ? 'REFUNDED' : current.status,
            nextAttemptAt: after(RETRY_MS),
          },
        });

        if (updated.status === 'REFUNDED') await queueResult(db, updated, 'payment.refunded');
      });
    } catch {
      await prisma.payment.updateMany({
        where: { attemptId: row.attemptId, status: 'REFUND_PENDING' },
        data: {
          attempts: { increment: 1 },
          nextAttemptAt: after(RETRY_MS),
          lastError: 'REFUND_RETRY',
        },
      });
    }
  }

  // Background worker: takes the next due payment and does whatever its status needs.
  async function run() {
    const row = await prisma.payment.findFirst({
      where: {
        mode: config.mode,
        status: { in: ['NEW', 'CREATING', 'READY', 'REFUND_PENDING'] },
        nextAttemptAt: { lte: now() },
      },
      orderBy: { nextAttemptAt: 'asc' },
    });

    if (!row) return;
    if (row.status === 'NEW') {
      await openOrder(row);
    } else if (row.status === 'CREATING') {
      // The worker stopped before saving Razorpay's reply.
      await requireReconciliation({ attemptId: row.attemptId, nextAttemptAt: { lte: now() } });
    } else if (row.status === 'READY') {
      await closeIfUnpaid(row);
    } else if (row.status === 'REFUND_PENDING') {
      await processRefund(row);
    }
  }

  // Returns the payment details the checkout page needs.
  async function get(userId, id) {
    z.uuid().parse(id);
    const row = await prisma.payment.findFirst({ where: { bookingId: id, userId } });
    if (!row) throw httpError('Payment not found', 404);
    return {
      bookingId: id,
      mode: row.mode,
      status: row.status,
      amountPaise: row.amountPaise,
      currency: row.currency,
      orderId: row.orderId,
      keyId: config.mode === 'RAZORPAY_TEST' ? config.keyId : null,
      deadlineAt: row.deadlineAt,
    };
  }

  return { handle, simulate, webhook, verifyCheckout, setRefundPaused, reconcile, run, get };
}

module.exports = { createPayments, PaymentError };
