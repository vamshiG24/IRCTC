const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, beforeEach, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../config');
const logger = require('../config/logger');
const { pool, checkDatabase } = require('../config/database');
const { createProcessedEventStore } = require('../services/processedEvents');
const { importLegacyMarkers } = require('../scripts/migrate');
const { createEmailHandler, NotificationError } = require('../services/email');

const {
  OTP_EMAIL,
  WELCOME_EMAIL,
  notificationEvent,
  encryptOtp,
} = require('../../shared/notifications');

describe('notification email delivery with PostgreSQL and stubbed SMTP', () => {
  const eventIds = [];

  const settings = {
    ...config,
    gmailUser: 'test@gmail.com',
    notificationEncryptionKey: 'b'.repeat(64),
  };

  const eventStore = createProcessedEventStore(pool);
  let messages;
  let mailer;
  let handle;
  before(async () => {
    logger.silent = true;
    await checkDatabase();
  });
  beforeEach(() => {
    messages = [];
    mailer = {
      sendMail: async (message) => {
        messages.push(message);
        return { accepted: [message.to] };
      },
    };
    handle = createEmailHandler({
      eventStore,
      mailer,
      config: settings,
      logger,
      wait: async () => {},
    });
  });
  after(async () => {
    if (eventIds.length) {
      await pool.query('DELETE FROM processed_events WHERE event_id = ANY($1::uuid[])', [eventIds]);
    }

    await pool.end();
  });

  function event(type = WELCOME_EMAIL) {
    const id = randomUUID();
    eventIds.push(id);
    return notificationEvent(
      type,
      type === OTP_EMAIL
        ? {
            email: 'test@example.com',
            otp: encryptOtp('042891', settings.notificationEncryptionKey, id),
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          }
        : { email: 'test@example.com', firstName: 'Alex', userId: randomUUID() },
      id,
    );
  }

  it('decrypts an OTP only for delivery and keeps the code out of the event', async () => {
    const input = event(OTP_EMAIL);
    assert.equal(JSON.stringify(input).includes('042891'), false);
    assert.deepEqual(await handle(input), { status: 'sent' });
    assert.match(messages[0].text, /042891/);
    assert.equal(messages[0].to, input.data.email);
  });
  it('labels reset codes separately and treats older events as signup codes', async () => {
    const reset = event(OTP_EMAIL);
    reset.data.purpose = 'reset';
    await handle(reset);
    assert.equal(messages[0].subject, 'Your IRCTC password reset code');
    assert.equal(/signup/i.test(messages[0].text + messages[0].html), false);
    await handle(event(OTP_EMAIL));
    assert.equal(messages[1].subject, 'Your IRCTC signup verification code');
    const unknown = event(OTP_EMAIL);
    unknown.data.purpose = 'other';
    await assert.rejects(handle(unknown), { code: 'INVALID_OTP_PURPOSE' });
  });
  it('escapes names in the welcome HTML', async () => {
    const input = event();
    input.data.firstName = '<script>alert(1)</script>';
    await handle(input);
    assert.match(messages[0].html, /&lt;script&gt;/);
    assert.equal(messages[0].html.includes('<script>'), false);
  });
  it('delivers booking confirmation and cancellation with durable duplicate handling', async () => {
    for (const state of ['CONFIRMED', 'CANCELLED']) {
      const id = randomUUID();
      eventIds.push(id);

      const input = notificationEvent(
        state === 'CONFIRMED' ? 'booking.confirmed.requested' : 'booking.cancelled.requested',
        {
          email: 'test@example.com',
          bookingId: randomUUID(),
          pnr: '1000000001',
          state,
          paymentState: state === 'CONFIRMED' ? 'SUCCEEDED' : 'REFUNDED',
          seats: [{ coachCode: 'S1<script>', seatNumber: '1' }],
        },
        id,
      );

      assert.deepEqual(await handle(input), { status: 'sent' });
      assert.deepEqual(await handle(input), { status: 'duplicate' });
      assert.match(messages.at(-1).text, /not valid for travel/);
      assert.equal(messages.at(-1).html.includes('<script>'), false);
    }

    assert.equal(messages.length, 2);
  });
  it('skips redelivery of an already accepted event', async () => {
    const input = event();
    await handle(input);
    assert.deepEqual(await handle(input), { status: 'duplicate' });
    assert.equal(messages.length, 1);
  });
  it('does not deliver an expired OTP', async () => {
    const input = event(OTP_EMAIL);
    // One clock reading, so the code is valid for exactly five minutes.
    const sentAt = Date.now() - 301000;
    input.occurredAt = new Date(sentAt).toISOString();
    input.data.expiresAt = new Date(sentAt + 300000).toISOString();
    assert.deepEqual(await handle(input), { status: 'expired' });
    assert.equal(messages.length, 0);
  });
  it('retries a temporary SMTP failure without changing the message ID', async () => {
    const input = event();
    let attempts = 0;
    mailer.sendMail = async (message) => {
      attempts += 1;
      messages.push(message);
      if (attempts < 3) throw new Error('private SMTP details');
      return { accepted: [message.to] };
    };

    await handle(input);
    assert.equal(attempts, 3);
    assert.equal(new Set(messages.map((message) => message.messageId)).size, 1);
  });
  it('records a sanitized failure after three attempts and releases the database lease', async () => {
    const input = event();
    let attempts = 0;
    mailer.sendMail = async () => {
      attempts += 1;
      throw new Error('secret password and message');
    };

    await assert.rejects(
      handle(input),
      (error) =>
        error instanceof NotificationError &&
        error.code === 'EMAIL_DELIVERY_FAILED' &&
        !error.message.includes('secret'),
    );
    assert.equal(attempts, 3);

    const {
      rows: [row],
    } = await pool.query('SELECT * FROM processed_events WHERE event_id = $1', [input.id]);

    assert.equal(row.status, 'failed');
    assert.equal(row.last_error_code, 'EMAIL_DELIVERY_FAILED');
    assert.equal(row.lease_owner, null);
    assert.equal(JSON.stringify(row).includes('secret'), false);
  });
  it('does not treat SMTP rejection as success', async () => {
    const input = event();
    mailer.sendMail = async () => ({ accepted: [] });
    await assert.rejects(handle(input), (error) => error.code === 'EMAIL_DELIVERY_FAILED');
  });
  it('prevents simultaneous processing of one event', async () => {
    const input = event();
    let release;

    const blocked = new Promise((resolve) => {
      release = resolve;
    });

    mailer.sendMail = async (message) => {
      messages.push(message);
      await blocked;
      return { accepted: [message.to] };
    };

    const first = handle(input);
    while (!messages.length) await delay(5);
    try {
      await assert.rejects(handle(input), /being processed/);
    } finally {
      release();
    }

    await first;
    assert.equal(messages.length, 1);
  });
  it('rejects a tampered ciphertext or an OTP copied to a different event', async () => {
    const first = event(OTP_EMAIL);
    const second = event(OTP_EMAIL);
    second.data.otp = first.data.otp;
    await assert.rejects(handle(second), (error) => error.code === 'INVALID_ENCRYPTED_OTP');
    first.data.otp.tag = '0'.repeat(32);
    await assert.rejects(handle(first), (error) => error.code === 'INVALID_ENCRYPTED_OTP');
    assert.equal(messages.length, 0);
  });
  it('rejects invalid email addresses, event versions, types, names, and expiry times', async () => {
    for (const change of [
      (input) => {
        input.version = 2;
      },
      (input) => {
        input.type = 'unknown';
      },
      (input) => {
        input.data.email = 'a@example.com\r\nBcc: victim@example.com';
      },
      (input) => {
        input.data.firstName = ' ';
      },
      (input) => {
        input.occurredAt = 'invalid';
      },
    ]) {
      const input = event();
      change(input);
      await assert.rejects(handle(input), (error) => error instanceof NotificationError);
    }

    const input = event(OTP_EMAIL);
    input.data.expiresAt = new Date(Date.now() + 3600000).toISOString();
    await assert.rejects(handle(input), (error) => error.code === 'INVALID_OTP_EXPIRY');
    assert.equal(messages.length, 0);
  });
  it('leaves processing pending after three failed status writes without resending SMTP', async () => {
    const input = event();
    let writes = 0;

    const failingStore = {
      ...eventStore,
      finish: async () => {
        writes += 1;
        throw new Error('Database unavailable');
      },
    };
    const handler = createEmailHandler({
      eventStore: failingStore,
      mailer,
      config: settings,
      logger,
      wait: async () => {},
    });

    await assert.rejects(handler(input), /Database unavailable/);
    assert.equal(writes, 3);
    assert.equal(messages.length, 1);

    const {
      rows: [row],
    } = await pool.query('SELECT status FROM processed_events WHERE event_id = $1', [input.id]);

    assert.equal(row.status, 'processing');
  });

  it('retries only status persistence after SMTP acceptance and then skips redelivery', async () => {
    const input = event();
    let writes = 0;

    const recoveringStore = {
      ...eventStore,
      finish: async (...args) => {
        if (++writes < 3) throw new Error('Temporary database outage');
        return eventStore.finish(...args);
      },
    };
    const handler = createEmailHandler({
      eventStore: recoveringStore,
      mailer,
      config: settings,
      logger,
      wait: async () => {},
    });

    assert.deepEqual(await handler(input), { status: 'sent' });
    assert.equal(writes, 3);
    assert.equal(messages.length, 1);

    const restarted = createEmailHandler({
      eventStore: createProcessedEventStore(pool),
      mailer,
      config: settings,
      logger,
    });

    assert.deepEqual(await restarted(input), { status: 'duplicate' });
    assert.equal(messages.length, 1);
  });

  it('handles a lost SQL acknowledgement after success without sending again', async () => {
    const input = event();
    let writes = 0;

    const store = {
      ...eventStore,
      finish: async (...args) => {
        await eventStore.finish(...args);
        if (++writes === 1) throw new Error('SQL acknowledgement lost');
      },
    };
    const handler = createEmailHandler({
      eventStore: store,
      mailer,
      config: settings,
      logger,
      wait: async () => {},
    });

    assert.deepEqual(await handler(input), { status: 'sent' });
    assert.equal(writes, 2);
    assert.equal(messages.length, 1);
  });

  it('never sends if PostgreSQL cannot claim the event', async () => {
    const store = {
      ...eventStore,
      claim: async () => {
        throw new Error('Database unavailable');
      },
    };

    const handler = createEmailHandler({ eventStore: store, mailer, config: settings, logger });
    await assert.rejects(handler(event()), /Database unavailable/);
    assert.equal(messages.length, 0);
  });

  it('recovers an expired lease after a worker crash and rejects the old owner', async () => {
    const input = event();
    const old = await eventStore.claim(input);
    await pool.query(
      "UPDATE processed_events SET lease_until = NOW() - INTERVAL '1 second' WHERE event_id = $1",
      [input.id],
    );
    const recovered = await eventStore.claim(input);
    assert.notEqual(recovered.owner, old.owner);
    await assert.rejects(eventStore.finish(input.id, old.owner, 'sent'), /lease lost/);
    await eventStore.finish(input.id, recovered.owner, 'sent');

    const {
      rows: [row],
    } = await pool.query('SELECT * FROM processed_events WHERE event_id = $1', [input.id]);

    assert.equal(row.attempts, 2);
    assert.equal(row.status, 'sent');
    assert.ok(row.processed_at);
    assert.equal(row.lease_until, null);
  });

  it('renews the database lease and allows retry of a failed event', async () => {
    const input = event();
    const first = await eventStore.claim(input);
    await eventStore.renew(input.id, first.owner);
    await eventStore.finish(input.id, first.owner, 'failed', 'EMAIL_DELIVERY_FAILED');
    assert.deepEqual(await handle(input), { status: 'sent' });

    const {
      rows: [row],
    } = await pool.query(
      'SELECT attempts, last_error_code FROM processed_events WHERE event_id = $1',
      [input.id],
    );

    assert.equal(row.attempts, 2);
    assert.equal(row.last_error_code, null);
  });

  it('imports existing Redis sent/expired markers once and prevents their redelivery', async () => {
    const sent = event();
    const expired = event(OTP_EMAIL);

    const entries = new Map([
      ['notificationservice:processed:' + sent.id, 'sent'],
      ['notificationservice:processed:' + expired.id, 'expired'],
      ['notificationservice:processed:invalid', 'sent'],
    ]);
    const legacyRedis = {
      scanIterator: async function* () {
        yield [...entries.keys()];
      },
      get: async (key) => entries.get(key),
    };

    const name = 'legacy_redis_test_' + randomUUID();
    const client = await pool.connect();
    try {
      assert.equal(await importLegacyMarkers(client, legacyRedis, { name }), 2);
      assert.equal(await importLegacyMarkers(client, legacyRedis, { name }), 0);
      assert.deepEqual(await handle(sent), { status: 'duplicate' });
      assert.deepEqual(await handle(expired), { status: 'duplicate' });
      assert.equal(messages.length, 0);
    } finally {
      await client.query('DELETE FROM notification_migrations WHERE name = $1', [name]);
      client.release();
    }
  });
});
