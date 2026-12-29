const { setTimeout: delay } = require('node:timers/promises');

const {
  OTP_EMAIL,
  WELCOME_EMAIL,
  BOOKING_CONFIRMED_EMAIL,
  BOOKING_CANCELLED_EMAIL,
  decryptOtp,
} = require('../../shared/notifications');

// An event that can never be sent, so retrying it is pointless.
class NotificationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Checks the event. The strict address check also blocks attempts to add extra recipients.
function validateEvent(event) {
  if (
    !event ||
    event.version !== 1 ||
    !/^[a-f0-9-]{36}$/i.test(event.id) ||
    ![OTP_EMAIL, WELCOME_EMAIL, BOOKING_CONFIRMED_EMAIL, BOOKING_CANCELLED_EMAIL].includes(
      event.type,
    ) ||
    typeof event.occurredAt !== 'string' ||
    !Number.isFinite(Date.parse(event.occurredAt)) ||
    Date.parse(event.occurredAt) > Date.now() + 60000 ||
    typeof event.data?.email !== 'string' ||
    event.data.email.length > 254 ||
    !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(event.data.email)
  ) {
    throw new NotificationError('INVALID_EVENT');
  }

  if (
    event.type === OTP_EMAIL &&
    (typeof event.data.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(event.data.expiresAt)) ||
      Date.parse(event.data.expiresAt) <= Date.parse(event.occurredAt) ||
      Date.parse(event.data.expiresAt) > Date.parse(event.occurredAt) + 300000)
  ) {
    throw new NotificationError('INVALID_OTP_EXPIRY');
  }

  if (event.type === OTP_EMAIL && ![undefined, 'signup', 'reset'].includes(event.data.purpose)) {
    throw new NotificationError('INVALID_OTP_PURPOSE');
  }

  if (
    event.type === WELCOME_EMAIL &&
    (typeof event.data.firstName !== 'string' ||
      !event.data.firstName.trim() ||
      event.data.firstName.length > 100 ||
      !/^[a-f0-9-]{36}$/i.test(event.data.userId))
  ) {
    throw new NotificationError('INVALID_WELCOME_EVENT');
  }
}

// Makes user text safe to place in an HTML email. Someone could sign up with a name that contains
// HTML.
function escapeHtml(value) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );
}

// Writes the subject and text for each type of email.
function renderEmail(event, config) {
  let content;
  if (event.type === OTP_EMAIL) {
    let otp;
    try {
      otp = decryptOtp(event.data.otp, config.notificationEncryptionKey, event.id);
    } catch {
      throw new NotificationError('INVALID_ENCRYPTED_OTP');
    }

    if (!/^\d{6}$/.test(otp)) throw new NotificationError('INVALID_ENCRYPTED_OTP');
    const label = event.data.purpose === 'reset' ? 'password reset' : 'signup verification';
    content = {
      subject: `Your IRCTC ${label} code`,
      text: `Your IRCTC ${label} code is ${otp}. It expires 5 minutes after your request. If you did not request this code, ignore this email.`,
      html: `<p>Your IRCTC ${label} code is:</p><p><strong>${otp}</strong></p><p>It expires 5 minutes after your request. If you did not request this code, ignore this email.</p>`,
    };
  } else if ([BOOKING_CONFIRMED_EMAIL, BOOKING_CANCELLED_EMAIL].includes(event.type)) {
    const d = event.data;
    if (
      !/^[a-f0-9-]{36}$/i.test(d.bookingId) ||
      (event.type === BOOKING_CONFIRMED_EMAIL && !/^\d{10}$/.test(d.pnr)) ||
      (d.pnr !== null && !/^\d{10}$/.test(d.pnr)) ||
      !['CONFIRMED', 'CANCELLED'].includes(d.state)
    ) {
      throw new NotificationError('INVALID_BOOKING_EVENT');
    }

    const confirmed = event.type === BOOKING_CONFIRMED_EMAIL;

    const seatText =
      confirmed && Array.isArray(d.seats)
        ? d.seats.map((s) => String(s.coachCode) + ' / ' + String(s.seatNumber)).join(', ')
        : '';

    const text = `IRCTC Demo: booking ${confirmed ? 'confirmed' : 'cancelled'}. Booking: ${d.bookingId}. PNR: ${d.pnr || 'not issued'}. ${confirmed ? 'Seats: ' + seatText + '. ' : ''}Payment: ${d.paymentState}. This is a learning project; this ticket is not valid for travel.`;
    content = {
      subject: confirmed ? 'IRCTC Demo booking confirmed' : 'IRCTC Demo booking cancelled',
      text,
      html: `<p>${escapeHtml(text)}</p>`,
    };
  } else {
    const name = event.data.firstName.trim();
    content = {
      subject: 'Welcome to IRCTC Demo',
      text: `Hi ${name}, welcome to IRCTC Demo! Your account is ready. Thanks for joining our learning project.`,
      html: `<p>Hi ${escapeHtml(name)},</p><p>Welcome to IRCTC Demo! Your account is ready.</p><p>Thanks for joining our learning project.</p>`,
    };
  }

  return {
    to: event.data.email,
    from: { address: config.gmailUser, name: config.emailFromName },
    messageId: `<${event.id}@irctc-demo.local>`,
    ...content,
  };
}

// Builds the function that sends one email. An event is claimed in the database first, so two
// consumers never send it at the same time.
function createEmailHandler({ eventStore, mailer, config, logger, wait = delay }) {
  return async function handleEmail(event, heartbeat = async () => {}) {
    validateEvent(event);
    const claim = await eventStore.claim(event);
    if (claim.duplicate) return { status: 'duplicate' };
    let leaseError;
    let renewal;

    const timer = setInterval(() => {
      if (renewal) return;
      renewal = eventStore
        .renew(event.id, claim.owner)
        .catch((error) => {
          leaseError = error;
        })
        .finally(() => {
          renewal = undefined;
        });
    }, 30000);

    timer.unref();

    // Retry the status write separately: SMTP must not run again in this handler
    // after the provider has accepted the email.
    async function finish(status, code) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await eventStore.finish(event.id, claim.owner, status, code);
          return;
        } catch (error) {
          if (attempt === 3) throw error;
          logger.warn('Retrying notification status write', { eventId: event.id, attempt });
          try {
            await heartbeat();
          } catch {
            /* Persist SMTP success even after a rebalance. */
          }

          await wait(1000 * 2 ** (attempt - 1));
        }
      }
    }

    try {
      const email = renderEmail(event, config);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (event.type === OTP_EMAIL && Date.parse(event.data.expiresAt) <= Date.now()) {
          await finish('expired');
          logger.info('Expired OTP email skipped', { eventId: event.id });
          return { status: 'expired' };
        }

        if (leaseError) throw leaseError;
        await eventStore.renew(event.id, claim.owner);
        await heartbeat();
        let accepted = false;
        try {
          const result = await mailer.sendMail(email);
          accepted = Boolean(result.accepted?.length);
        } catch {
          /* SMTP errors can include secrets or message contents. */
        }

        if (accepted) {
          await finish('sent');
          logger.info('Email accepted by provider', { eventId: event.id, type: event.type });
          return { status: 'sent' };
        }

        logger.warn('Email delivery attempt failed', { eventId: event.id, attempt });
        if (attempt < 3) await wait(1000 * 2 ** (attempt - 1));
      }

      throw new NotificationError('EMAIL_DELIVERY_FAILED');
    } catch (error) {
      if (error instanceof NotificationError) await finish('failed', error.code);
      // Infrastructure errors retain the lease for recovery after its expiry.
      throw error;
    } finally {
      clearInterval(timer);
      if (renewal) await renewal;
    }
  };
}

module.exports = { createEmailHandler, validateEvent, renderEmail, NotificationError };
