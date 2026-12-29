// The booking saga: a background worker that moves each booking through its states.
//
//   RESERVING -> AWAITING_PAYMENT -> CONFIRMING -> CONFIRMED
//        \_____________|________________/
//                      v  (rejected, timed out or cancelled)
//                COMPENSATING -> REFUND_PENDING (only if money was paid) -> CANCELLED / FAILED
//
// Seats, payments and bookings live in different databases, so one transaction cannot cover
// them all. Each step is saved before the next begins, and failures are undone by compensation.
const { changeState, queuePaymentCommand } = require('./bookings');
const { quoteFare } = require('./fares');

const AWAIT_PAYMENT_POLL_MS = 2000;
const REFUND_POLL_MS = 5000;
const REFUND_RESEND_AFTER_MS = 30000;
const MAX_RETRY_DELAY_MS = 30000;

// A 4xx means Inventory understood and refused, so retrying cannot help.
function isRejection(error) {
  return error.statusCode >= 400 && error.statusCode < 500;
}

// Checks that Inventory held exactly what this booking asked for before we charge for it.
function assertHoldMatchesBooking(hold, booking) {
  if (
    hold.runId !== booking.runId ||
    hold.classCode !== booking.classCode ||
    hold.fromSequence !== booking.fromSequence ||
    hold.toSequence !== booking.toSequence ||
    hold.seats.length !== booking.passengers.length
  ) {
    throw new Error('Inventory hold mismatch');
  }

  const chosenSeats = booking.requestedSeatIds;
  if (
    chosenSeats?.length &&
    hold.seats.some(
      (seat, index) => seat.seatId !== chosenSeats[index] || seat.passengerIndex !== index,
    )
  ) {
    throw new Error('Inventory selected-seat mismatch');
  }
}

// Creates the saga worker. `now` can be replaced so tests control the clock.
function createSaga({ prisma, inventory, config, logger, now = () => new Date() }) {
  // Returns a time the given number of milliseconds from now.
  const after = (milliseconds) => new Date(+now() + milliseconds);

  // Starts undoing a booking. The next step releases its seats and refunds any payment.
  function startCompensation(db, booking, reason, failureCode = reason) {
    return changeState(db, booking, 'COMPENSATING', reason, { failureCode });
  }

  // RESERVING: hold the seats, work out the fare, then ask Payment to collect it.
  async function reserveSeats(db, booking) {
    if (booking.deadlineAt <= now()) return startCompensation(db, booking, 'HOLD_TIMEOUT');

    let hold;
    try {
      hold = await inventory.hold(booking.id, {
        userId: booking.userId,
        runId: booking.runId,
        fromSequence: booking.fromSequence,
        toSequence: booking.toSequence,
        classCode: booking.classCode,
        quantity: booking.passengers.length,
        deadlineAt: booking.deadlineAt.toISOString(),
        ...(booking.requestedSeatIds?.length ? { requestedSeatIds: booking.requestedSeatIds } : {}),
      });
    } catch (error) {
      if (isRejection(error)) return startCompensation(db, booking, 'HOLD_REJECTED');
      throw error;
    }

    if (hold.status !== 'HELD' || Date.parse(hold.expiresAt) <= +now()) {
      const failureCode = hold.snapshot?.reason || 'HOLD_REJECTED';
      return startCompensation(db, booking, 'HOLD_REJECTED', failureCode);
    }

    assertHoldMatchesBooking(hold.snapshot, booking);

    const { seats, ...journey } = hold.snapshot;

    const fare = await quoteFare(
      db,
      booking.classCode,
      journey.distanceMeters,
      booking.passengers.length,
      now(),
    );

    if (!fare) return startCompensation(db, booking, 'FARE_NOT_CONFIGURED');

    const updated = await changeState(db, booking, 'AWAITING_PAYMENT', 'SEATS_HELD', {
      amountPaise: fare.amountPaise,
      journey: { ...journey, fare },
      seats,
      holdExpiresAt: new Date(hold.expiresAt),
      paymentState: 'PENDING',
      nextAttemptAt: after(AWAIT_PAYMENT_POLL_MS),
    });

    await queuePaymentCommand(db, updated, 'payment.requested', config, now());
    return updated;
  }

  // AWAITING_PAYMENT: the payment event moves the booking on, so this only checks for a timeout.
  async function checkPaymentTimeout(db, booking) {
    if (booking.holdExpiresAt <= now() || booking.deadlineAt <= now()) {
      return startCompensation(db, booking, 'PAYMENT_TIMEOUT');
    }

    return db.booking.update({
      where: { id: booking.id },
      data: { nextAttemptAt: after(AWAIT_PAYMENT_POLL_MS) },
    });
  }

  // CONFIRMING: payment succeeded, so turn the temporary seat hold into a permanent booking.
  async function confirmSeats(db, booking) {
    let hold;
    try {
      hold = await inventory.confirm(booking.id, booking.userId);
    } catch (error) {
      if (isRejection(error)) return startCompensation(db, booking, 'CONFIRM_REJECTED');
      throw error;
    }

    if (hold.status !== 'CONFIRMED') return startCompensation(db, booking, 'CONFIRM_REJECTED');

    return changeState(db, booking, 'CONFIRMED', 'INVENTORY_CONFIRMED', { nextAttemptAt: now() });
  }

  // COMPENSATING: release the seats first, then refund or cancel the payment if there was one.
  async function compensate(db, booking) {
    const released = await inventory.release(booking.id, booking.userId);
    if (released.status !== 'RELEASED') throw new Error('Release not acknowledged');

    if (['SUCCEEDED', 'REFUND_PENDING'].includes(booking.paymentState)) {
      await queuePaymentCommand(db, booking, 'payment.refund.requested', config, now());
      return changeState(db, booking, 'REFUND_PENDING', 'REFUND_REQUIRED', {
        paymentState: 'REFUND_PENDING',
        nextAttemptAt: after(REFUND_POLL_MS),
      });
    }

    if (booking.paymentState === 'PENDING') {
      await queuePaymentCommand(db, booking, 'payment.cancel.requested', config, now());
    }

    // FAILED means it never reached payment; CANCELLED means someone or something stopped it.
    const neverStarted = booking.paymentState === 'NOT_REQUESTED' && !booking.cancelRequested;
    return changeState(
      db,
      booking,
      neverStarted ? 'FAILED' : 'CANCELLED',
      booking.failureCode || 'ROLLED_BACK',
      { nextAttemptAt: now() },
    );
  }

  // REFUND_PENDING: finish once refunded, otherwise resend a request that got no answer.
  async function waitForRefund(db, booking) {
    if (booking.paymentState === 'REFUNDED') {
      return changeState(db, booking, 'CANCELLED', 'REFUND_CONFIRMED', { nextAttemptAt: now() });
    }

    const request = await queuePaymentCommand(
      db,
      booking,
      'payment.refund.requested',
      config,
      now(),
    );

    if (request.publishedAt && +now() - +request.publishedAt > REFUND_RESEND_AFTER_MS) {
      // Same command ID, so Payment will not refund twice.
      await db.bookingOutboxEvent.update({
        where: { id: request.id },
        data: { publishedAt: null, nextAttemptAt: now() },
      });
    }

    return db.booking.update({
      where: { id: booking.id },
      data: { nextAttemptAt: after(REFUND_POLL_MS) },
    });
  }

  const stepForState = {
    RESERVING: reserveSeats,
    AWAITING_PAYMENT: checkPaymentTimeout,
    CONFIRMING: confirmSeats,
    COMPENSATING: compensate,
    REFUND_PENDING: waitForRefund,
  };

  // Runs one step for a booking. A cancellation request always takes priority.
  async function runStep(db, booking) {
    let current = booking;
    if (booking.cancelRequested && !['COMPENSATING', 'REFUND_PENDING'].includes(booking.state)) {
      current = await changeState(db, booking, 'COMPENSATING', 'CANCELLATION_REQUESTED');
    }

    return stepForState[current.state]?.(db, current);
  }

  // Saves a retry with exponential backoff, so a struggling service is not flooded.
  async function scheduleRetry(db, booking, error) {
    const attempts = booking.attempts + 1;
    const delay = Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** Math.min(attempts, 6));
    await db.booking.update({
      where: { id: booking.id },
      data: {
        attempts,
        lastError: error.code === 'EOPENBREAKER' ? 'INVENTORY_CIRCUIT_OPEN' : 'STEP_RETRY',
        nextAttemptAt: after(delay),
      },
    });
    logger.warn('Booking saga step will be retried', {
      bookingId: booking.id,
      state: booking.state,
      attempts,
    });
  }

  // Claims one due booking and runs its next step. Returns false when nothing is due.
  async function processNext(db, bookingId) {
    // SKIP LOCKED lets several workers run together without picking the same booking.
    const [due] = await db.$queryRaw`
      SELECT id FROM bookings
      WHERE state NOT IN ('CONFIRMED','CANCELLED','FAILED') AND next_attempt_at<=${now()}
        AND (${bookingId}::uuid IS NULL OR id=${bookingId}::uuid)
      ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;

    if (!due) return false;
    const booking = await db.booking.findUnique({ where: { id: due.id } });

    // The savepoint undoes a half-finished step but still lets us save the retry time.
    await db.$executeRawUnsafe('SAVEPOINT booking_step');
    try {
      await runStep(db, booking);
    } catch (error) {
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT booking_step');
      await scheduleRetry(db, booking, error);
    }

    return true;
  }

  // Processes up to `limit` due bookings, each in its own transaction. Returns how many ran.
  async function run({ limit = 10, bookingId = null } = {}) {
    let count = 0;
    while (count < limit) {
      const worked = await prisma.$transaction((db) => processNext(db, bookingId), {
        timeout: 30000,
        maxWait: 10000,
      });

      if (!worked) break;
      count++;
    }

    return count;
  }

  return { run };
}

module.exports = { createSaga };
