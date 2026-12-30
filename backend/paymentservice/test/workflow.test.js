const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHmac } = require('node:crypto');
const { describe, it, before, after } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
process.env.PAYMENT_EVENT_SECRET = randomBytes(40).toString('hex');
process.env.BOOKING_INVENTORY_SECRET = randomBytes(40).toString('hex');
process.env.GATEWAY_SHARED_SECRET = randomBytes(40).toString('hex');
const config = require('../config');
const bookingConfig = require('../../bookingservice/config');
const inventoryConfig = require('../../inventoryservice/config');
for (const [value, prefix] of [
  [config.databaseUrl, 'payments'],
  [bookingConfig.databaseUrl, 'booking'],
  [inventoryConfig.databaseUrl, 'inventory'],
]) {
  if (!new RegExp('^/irctc_' + prefix + '_test_[a-f0-9]+$').test(new URL(value).pathname)) {
    throw new Error('Use three isolated test databases');
  }
}

const prisma = require('../config/prisma');
const bookingDb = require('../../bookingservice/config/prisma');
const source = require('../../inventoryservice/config/prisma');
const { createPayments } = require('../services/payments');
const { createRuntime } = require('../services/runtime');
const { createApp } = require('../app');
const { createBookings } = require('../../bookingservice/services/bookings');
const { createFares } = require('../../bookingservice/services/fares');
const { createSaga } = require('../../bookingservice/services/saga');
const { createEventHandler } = require('../../bookingservice/services/events');
const { createPublisher } = require('../../bookingservice/services/publisher');
const { createNotifications } = require('../../bookingservice/services/notifications');
const { createConsumer } = require('../../bookingservice/consumers/events');
const { createHoldService } = require('../../inventoryservice/services/holds');
const { createCatalogStore } = require('../../inventoryservice/services/catalog');
const { validateEvent } = require('../../inventoryservice/services/catalogValidation');
const { createMaterializer } = require('../../inventoryservice/services/materializer');
const { fixture, event } = require('../../inventoryservice/test/fixtures');
const { sign } = require('../../shared/paymentContract');
const { verifyWebhook, createProvider } = require('../services/provider');
const { createTopics } = require('../../shared/test/createTopics');

const {
  renderEmail,
  validateEvent: validateEmail,
} = require('../../notificationservice/services/email');

const logger = { info() {}, warn() {}, error() {} };
describe(
  'Payments, booking saga, segment inventory, tickets and emails',
  { timeout: 180000 },
  () => {
    let clock = Date.parse('2030-01-06T12:00:00Z');
    const now = () => new Date(clock);
    const settings = { ...config, mode: 'MOCK' };
    const payments = createPayments({ prisma, config: settings, now });
    const bookings = createBookings({ prisma: bookingDb, config: bookingConfig, now });
    const fares = createFares({ prisma: bookingDb, now });
    const holds = createHoldService({ prisma: source, now });

    const inventory = {
      hold: holds.create,
      confirm: (id, userId) => holds.confirm(id, { userId }),
      release: (id, userId) => holds.release(id, { userId }),
    };

    const saga = createSaga({ prisma: bookingDb, config: bookingConfig, inventory, logger, now });
    const handler = createEventHandler({ prisma: bookingDb, config: bookingConfig, now });

    const catalog = createCatalogStore({
      prisma: source,
      config: { ...inventoryConfig, windowDays: 7 },
      now,
    });

    const materializer = createMaterializer({ prisma: source, logger, now });
    const get = (id) => bookingDb.booking.findUniqueOrThrow({ where: { id } });
    const pay = (id) => prisma.payment.findUniqueOrThrow({ where: { bookingId: id } });

    async function step(id) {
      await bookingDb.booking.update({ where: { id }, data: { nextAttemptAt: now() } });
      await saga.run({ limit: 1, bookingId: id });
      return get(id);
    }

    async function commands(id, adapter = payments) {
      for (const row of await bookingDb.bookingOutboxEvent.findMany({
        where: { bookingId: id },
        orderBy: { sequence: 'asc' },
      })) {
        if (row.payload.type.startsWith('payment.')) await adapter.handle(row.payload);
      }
    }

    async function results(id) {
      for (const row of await prisma.paymentOutbox.findMany({
        where: { bookingId: id },
        orderBy: { nextAttemptAt: 'asc' },
      })) {
        await handler.payment(row.payload);
      }
    }

    async function work(id, adapter = payments) {
      await prisma.payment.update({
        where: { bookingId: id },
        data: { nextAttemptAt: new Date(0) },
      });
      await adapter.run();
    }

    async function setup(extra = {}) {
      const g = fixture();
      await catalog.apply(validateEvent(event('SCHEDULE', g.schedule, 'published')));
      await materializer.run({ limit: 100 });

      const run = await source.trainRun.findUniqueOrThrow({
        where: {
          scheduleId_originDate: { scheduleId: g.schedule.id, originDate: new Date('2030-01-07') },
        },
      });

      const userId = randomUUID();

      const body = {
        runId: run.id,
        fromSequence: 1,
        toSequence: 3,
        classCode: 'SL',
        passengers: [{ name: 'Demo Traveller', age: 25, gender: 'OTHER' }],
        ...extra,
      };

      const result = await bookings.create(userId, randomUUID(), body);
      return { ...g, run, userId, id: result.data.id, body };
    }

    async function ready(g) {
      await step(g.id);
      await commands(g.id);
      await work(g.id);
      assert.equal((await pay(g.id)).status, 'READY');
    }

    async function paid(g) {
      await ready(g);
      await payments.simulate(g.userId, g.id, 'success');
      await results(g.id);
      await step(g.id);
      return get(g.id);
    }

    let server;
    let url;
    before(async () => {
      await bookingDb.fareRule.create({
        data: {
          classCode: 'SL',
          basePaise: 500,
          perKmPaise: 100,
          minimumPaise: 100,
          taxBasisPoints: 500,
          effectiveFrom: new Date('2029-01-01'),
          createdBy: randomUUID(),
        },
      });
      server = createApp({
        config: settings,
        logger,
        runtime: { ready: async () => true, payments },
      }).listen(0);
      await new Promise((r) => server.once('listening', r));
      url = 'http://localhost:' + server.address().port;
    });
    after(async () => {
      if (server) await new Promise((r) => server.close(r));
      await prisma.$disconnect();
      await bookingDb.$disconnect();
      await source.$disconnect();
    });
    it('holds only the requested segments and confirms with a unique PNR after captured mock payment', async () => {
      const g = await setup();
      const booking = await paid(g);

      assert.equal(booking.state, 'CONFIRMED');
      assert.match(booking.pnr, /^\d{10}$/);
      assert.equal(booking.amountPaise, 21525);
      assert.equal(
        (await source.inventoryHold.findUnique({ where: { bookingId: g.id } })).status,
        'CONFIRMED',
      );
      const ticket = await bookings.ticket(g.userId, g.id);
      assert.equal(ticket.demo, true);
      assert.equal(ticket.data.pnr, booking.pnr);
      await assert.rejects(bookings.ticket(randomUUID(), g.id), (e) => e.statusCode === 404);

      const original = await bookingDb.bookingOutboxEvent.findUnique({
        where: { dedupeKey: g.id + ':payment' },
      });

      await payments.handle(original.payload);
      await results(g.id);
      assert.equal((await get(g.id)).pnr, booking.pnr);
      assert.equal(await prisma.payment.count({ where: { bookingId: g.id } }), 1);
    });
    it('payment failure releases the interval and never issues a ticket', async () => {
      const g = await setup();
      await ready(g);
      await payments.simulate(g.userId, g.id, 'failure');
      await results(g.id);
      await step(g.id);
      assert.equal((await get(g.id)).state, 'CANCELLED');
      assert.equal((await get(g.id)).pnr, null);
      assert.equal(
        await source.seatAllocation.count({ where: { bookingId: g.id, status: 'HELD' } }),
        0,
      );
      await assert.rejects(bookings.ticket(g.userId, g.id), (e) => e.statusCode === 409);
    });
    it('confirmed cancellation releases seats and waits for processed refund acknowledgement', async () => {
      const g = await setup();
      const row = await paid(g);

      await bookings.cancel(g.userId, g.id, { expectedRevision: row.revision });
      await step(g.id);
      assert.equal((await get(g.id)).state, 'REFUND_PENDING');
      await commands(g.id);
      await work(g.id);
      assert.equal((await pay(g.id)).status, 'REFUNDED');
      await results(g.id);
      assert.equal((await get(g.id)).state, 'CANCELLED');
      assert.equal((await get(g.id)).paymentState, 'REFUNDED');
      await commands(g.id);
      assert.equal(
        await prisma.paymentOutbox.count({
          where: { bookingId: g.id, payload: { path: ['type'], equals: 'payment.refunded' } },
        }),
        1,
      );
    });
    it('pauses only the selected refund without falsely completing it, and can resume the same operation', async () => {
      const g = await setup();
      const row = await paid(g);

      await bookings.cancel(g.userId, g.id, { expectedRevision: row.revision });
      await step(g.id);
      await commands(g.id);
      assert.equal((await payments.setRefundPaused(g.id, true)).status, 'REFUND_PAUSED');
      await payments.setRefundPaused(g.id, true);
      await commands(g.id);
      await work(g.id);
      const paused = await pay(g.id);
      assert.equal(paused.status, 'REFUND_PAUSED');
      assert.equal(paused.refundId, null);
      assert.equal((await get(g.id)).paymentState, 'REFUND_PENDING');
      assert.equal(
        await source.seatAllocation.count({ where: { bookingId: g.id, status: 'BOOKED' } }),
        0,
      );
      assert.equal(
        await prisma.paymentOutbox.count({
          where: { bookingId: g.id, payload: { path: ['type'], equals: 'payment.refunded' } },
        }),
        0,
      );
      assert.equal((await payments.get(g.userId, g.id)).status, 'REFUND_PAUSED');

      const another = await setup();
      const other = await paid(another);

      await bookings.cancel(another.userId, another.id, { expectedRevision: other.revision });
      await step(another.id);
      await commands(another.id);
      await work(another.id);
      assert.equal((await pay(another.id)).status, 'REFUNDED');
      assert.equal((await pay(g.id)).status, 'REFUND_PAUSED');
      await payments.setRefundPaused(g.id, false);
      await work(g.id);
      await results(g.id);
      assert.equal((await pay(g.id)).refundCommandId, paused.refundCommandId);
      assert.equal((await get(g.id)).state, 'CANCELLED');
      assert.equal((await get(g.id)).paymentState, 'REFUNDED');
      await assert.rejects(payments.setRefundPaused(g.id, true), (e) => e.statusCode === 409);
    });
    it('keeps a provider result arriving during a refund pause without restarting retries', async () => {
      for (const providerStatus of ['pending', 'processed']) {
        const g = await setup();
        const row = await paid(g);

        await bookings.cancel(g.userId, g.id, { expectedRevision: row.revision });
        await step(g.id);
        await commands(g.id);
        await prisma.payment.update({
          where: { bookingId: g.id },
          data: { mode: 'RAZORPAY_TEST' },
        });
        const payment = await pay(g.id);
        let started;
        let finish;

        const entered = new Promise((r) => {
          started = r;
        });
        const blocked = new Promise((r) => {
          finish = r;
        });

        let calls = 0;

        const adapter = createPayments({
          prisma,
          config: { ...settings, mode: 'RAZORPAY_TEST' },
          now,
          provider: {
            refund: async () => {
              calls++;
              started();
              await blocked;
              return {
                id: 'rfnd_' + randomUUID().replaceAll('-', ''),
                payment_id: payment.paymentReference,
                amount: payment.amountPaise,
                status: providerStatus,
              };
            },
          },
        });

        const running = work(g.id, adapter);
        await entered;
        await adapter.setRefundPaused(g.id, true);
        finish();
        await running;
        const current = await pay(g.id);
        assert.ok(current.refundId);
        assert.equal(current.status, providerStatus === 'processed' ? 'REFUNDED' : 'REFUND_PAUSED');
        if (providerStatus === 'pending') {
          await work(g.id, adapter);
          assert.equal(calls, 1);
          await adapter.setRefundPaused(g.id, false);

          const completing = createPayments({
            prisma,
            config: { ...settings, mode: 'RAZORPAY_TEST' },
            now,
            provider: {
              refundStatus: async (id) => ({
                id,
                payment_id: payment.paymentReference,
                amount: payment.amountPaise,
                status: 'processed',
              }),
            },
          });

          await work(g.id, completing);
        }

        await results(g.id);
        assert.equal((await get(g.id)).paymentState, 'REFUNDED');
        assert.equal(
          await prisma.paymentOutbox.count({
            where: { bookingId: g.id, payload: { path: ['type'], equals: 'payment.refunded' } },
          }),
          1,
        );
      }
    });
    it('cancel-before-create prevents a delayed payment order', async () => {
      const g = await setup();
      await step(g.id);
      const row = await get(g.id);
      await bookings.cancel(g.userId, g.id, { expectedRevision: row.revision });
      await step(g.id);

      const rows = await bookingDb.bookingOutboxEvent.findMany({
        where: { bookingId: g.id },
        orderBy: { sequence: 'desc' },
      });

      for (const r of rows) await payments.handle(r.payload);
      await work(g.id);
      assert.equal((await pay(g.id)).status, 'FAILED');
      await assert.rejects(
        payments.simulate(g.userId, g.id, 'success'),
        (e) => e.statusCode === 409,
      );
    });
    it('does not let HTTP clients set amounts or pay another owner; direct access requires gateway trust', async () => {
      const g = await setup();
      await ready(g);
      let r = await fetch(url + '/api/v1/payments/bookings/' + g.id);
      assert.equal(r.status, 403);
      await r.text();

      const headers = {
        'Content-Type': 'application/json',
        'X-Gateway-Key': settings.gatewaySharedSecret,
        'X-User-ID': g.userId,
        'X-Session-ID': randomUUID(),
      };

      r = await fetch(url + '/api/v1/payments/bookings/' + g.id + '/mock', {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'success', amountPaise: 1 }),
      });
      assert.equal(r.status, 400);
      await r.text();
      await assert.rejects(
        payments.simulate(randomUUID(), g.id, 'success'),
        (e) => e.statusCode === 404,
      );
      await assert.rejects(
        payments.handle({ id: randomUUID() }),
        (e) => e.code === 'INVALID_PAYMENT_COMMAND',
      );
      assert.equal((await payments.get(g.userId, g.id)).amountPaise, (await get(g.id)).amountPaise);
    });
    it('freezes the database fare quote and rejects missing class fares with seat rollback', async () => {
      const g = await setup();
      await ready(g);
      const quote = (await get(g.id)).journey.fare;
      await fares.create(randomUUID(), {
        classCode: 'SL',
        basePaise: 2000,
        perKmPaise: 300,
        minimumPaise: 100,
        taxBasisPoints: 0,
        effectiveFrom: now().toISOString(),
      });
      assert.deepEqual((await get(g.id)).journey.fare, quote);
      const missing = await setup({ classCode: '3A' });
      await step(missing.id);
      await step(missing.id);
      assert.equal((await get(missing.id)).failureCode, 'FARE_NOT_CONFIGURED');
      assert.equal((await get(missing.id)).state, 'FAILED');
      assert.equal(
        await source.seatAllocation.count({ where: { bookingId: missing.id, status: 'HELD' } }),
        0,
      );
    });
    it('retries contact lookup, persists one email event, and renders both booking templates without SMTP', async () => {
      const g = await setup();
      await paid(g);
      let offline = true;

      const worker = createNotifications({
        prisma: bookingDb,
        config: { ...bookingConfig, userServiceUrl: 'http://users' },
        now,
        fetcher: async () => {
          if (offline) throw new Error();
          return { ok: true, json: async () => ({ email: 'demo@example.com' }) };
        },
      });

      await worker.run();
      assert.ok(await bookingDb.bookingNotificationJob.count({ where: { attempts: { gt: 0 } } }));
      offline = false;
      await bookingDb.bookingNotificationJob.updateMany({
        where: { completedAt: null },
        data: { nextAttemptAt: new Date(0) },
      });
      for (let n = 0; n < 30; n++) await worker.run();

      const out = await bookingDb.bookingOutboxEvent.findUniqueOrThrow({
        where: { dedupeKey: g.id + ':booking.confirmed.requested' },
      });

      validateEmail(out.payload);

      const message = renderEmail(out.payload, {
        gmailUser: 'sender@example.com',
        emailFromName: 'Demo',
      });

      assert.match(message.text, /not valid for travel/);
      assert.match(message.text, new RegExp((await get(g.id)).pnr));

      const cancelled = {
        ...out.payload,
        type: 'booking.cancelled.requested',
        data: { ...out.payload.data, state: 'CANCELLED', paymentState: 'REFUNDED' },
      };

      validateEmail(cancelled);
      assert.match(renderEmail(cancelled, {}).text, /cancelled/);
      assert.equal(
        await bookingDb.bookingOutboxEvent.count({
          where: { dedupeKey: g.id + ':booking.confirmed.requested' },
        }),
        1,
      );
    });
    it('creates only one provider order under concurrent workers and requires reconciliation after ambiguous creation', async () => {
      const g = await setup();
      await step(g.id);
      let calls = 0;
      const warnings = [];
      const testSettings = { ...settings, mode: 'RAZORPAY_TEST' };

      const test = createPayments({
        prisma,
        config: testSettings,
        now,
        logger: { warn: (message, details) => warnings.push(details) },
        provider: {
          order: async () => {
            calls++;
            await delay(20);
            throw new Error('lost response');
          },
        },
      });

      await test.handle(
        (await bookingDb.bookingOutboxEvent.findUnique({ where: { dedupeKey: g.id + ':payment' } }))
          .payload,
      );
      await prisma.payment.update({
        where: { bookingId: g.id },
        data: { nextAttemptAt: new Date(0) },
      });
      await Promise.all([test.run(), test.run()]);
      assert.equal(calls, 1);
      assert.equal((await pay(g.id)).status, 'RECONCILIATION_REQUIRED');
      assert.deepEqual(
        warnings.map((details) => details.reason),
        ['lost response'],
      );
      await test.run();
      assert.equal(calls, 1);
      const row = await pay(g.id);

      const order = {
        id: 'order_test123',
        receipt: row.attemptId,
        amount: row.amountPaise,
        currency: 'INR',
        notes: { bookingId: g.id },
      };
      const reconciler = createPayments({
        prisma,
        config: testSettings,
        now,
        provider: { getOrder: async () => order },
      });

      await reconciler.reconcile(row.attemptId, order.id);
      assert.equal((await pay(g.id)).status, 'READY');
      await assert.rejects(test.simulate(g.userId, g.id, 'success'), (e) => e.statusCode === 404);
    });
    it('confirms one booking, one PNR and one seat allocation when callback and webhook race', async () => {
      const g = await setup();
      await ready(g);

      const row = await pay(g.id);
      const orderId = 'order_' + randomUUID().replaceAll('-', '');
      const paymentId = 'pay_' + randomUUID().replaceAll('-', '');

      await prisma.payment.update({
        where: { bookingId: g.id },
        data: { mode: 'RAZORPAY_TEST', orderId },
      });
      const keySecret = randomBytes(40).toString('hex');

      const test = createPayments({
        prisma,
        config: { ...settings, mode: 'RAZORPAY_TEST', keySecret },
        now,
        provider: {
          payment: async () => ({
            id: paymentId,
            order_id: orderId,
            amount: row.amountPaise,
            currency: row.currency,
            status: 'captured',
            captured: true,
          }),
        },
      });
      const body = {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: createHmac('sha256', keySecret)
          .update(orderId + '|' + paymentId)
          .digest('hex'),
      };

      const webhook = { payload: { payment: { entity: { id: paymentId } } } };
      await Promise.all([
        test.verifyCheckout(g.userId, g.id, body),
        test.webhook(webhook, 'evt_race_' + paymentId),
        test.verifyCheckout(g.userId, g.id, body),
        test.webhook(webhook, 'evt_race_' + paymentId),
      ]);
      assert.equal(
        await prisma.paymentOutbox.count({
          where: { dedupeKey: row.attemptId + ':payment.succeeded' },
        }),
        1,
      );
      await results(g.id);
      await results(g.id);
      await step(g.id);
      const confirmed = await get(g.id);
      assert.equal(confirmed.state, 'CONFIRMED');
      assert.match(confirmed.pnr, /^\d{10}$/);
      await test.webhook(webhook, 'evt_later_' + paymentId);
      await test.verifyCheckout(g.userId, g.id, body);
      await results(g.id);
      await step(g.id);
      assert.equal((await get(g.id)).pnr, confirmed.pnr);
      assert.equal((await get(g.id)).revision, confirmed.revision);
      assert.equal(
        await bookingDb.bookingTransition.count({
          where: { bookingId: g.id, toState: 'CONFIRMED' },
        }),
        1,
      );
      assert.equal(
        await source.seatAllocation.count({ where: { bookingId: g.id, status: 'BOOKED' } }),
        1,
      );
      assert.equal(
        await bookingDb.bookingNotificationJob.count({
          where: { bookingId: g.id, type: 'booking.confirmed.requested' },
        }),
        1,
      );
    });
    it('verifies raw webhook bytes and reports late captures for compensation; duplicates cannot capture twice', async () => {
      const g = await setup();
      await ready(g);
      clock += 301000;
      await step(g.id);
      await step(g.id);
      assert.equal((await get(g.id)).state, 'CANCELLED');
      const row = await pay(g.id);
      await prisma.payment.update({ where: { bookingId: g.id }, data: { mode: 'RAZORPAY_TEST' } });

      const test = createPayments({
        prisma,
        config: { ...settings, mode: 'RAZORPAY_TEST' },
        now,
        provider: {
          payment: async () => ({
            id: 'pay_late123',
            order_id: row.orderId,
            amount: row.amountPaise,
            currency: 'INR',
            status: 'captured',
            captured: true,
          }),
          refund: async () => ({
            id: 'rfnd_late123',
            status: 'processed',
            amount: row.amountPaise,
            payment_id: 'pay_late123',
          }),
        },
      });

      const body = { payload: { payment: { entity: { id: 'pay_late123' } } } };

      const raw = Buffer.from(JSON.stringify(body));
      const secret = 'test-webhook-secret';

      const signature = createHmac('sha256', secret).update(raw).digest('hex');
      assert.equal(verifyWebhook(raw, signature, secret), true);
      assert.equal(
        verifyWebhook(Buffer.from(JSON.stringify(body, null, 2)), signature, secret),
        false,
      );
      await test.webhook(body, 'evt_late123');
      await test.webhook(body, 'evt_late123');
      await results(g.id);
      await step(g.id);
      assert.equal((await get(g.id)).state, 'REFUND_PENDING');
      await commands(g.id, test);
      await work(g.id, test);
      await results(g.id);
      assert.equal((await get(g.id)).paymentState, 'REFUNDED');
      assert.equal(
        await prisma.paymentOutbox.count({
          where: { dedupeKey: row.attemptId + ':payment.succeeded' },
        }),
        1,
      );
    });
    it('uses the stable refund-command ID for Razorpay retry requests', async () => {
      const seen = [];

      const provider = createProvider(
        { keyId: 'rzp_test_fake', keySecret: 'fake' },
        async (url, options) => {
          seen.push({ url, options });
          return { ok: true, text: async () => JSON.stringify({ id: 'rfnd_test' }) };
        },
      );
      const row = {
        paymentReference: 'pay_test',
        amountPaise: 1000,
        refundCommandId: randomUUID(),
      };

      await provider.refund(row);
      await provider.refund(row);
      assert.equal(seen[0].options.headers['X-Refund-Idempotency'], row.refundCommandId);
      assert.deepEqual(seen[0].options, seen[1].options);
    });
    it('rejects forged webhook HTTP requests and commits captured results before acknowledging delivery', async () => {
      const g = await setup();
      await ready(g);
      const row = await pay(g.id);
      await prisma.payment.update({ where: { bookingId: g.id }, data: { mode: 'RAZORPAY_TEST' } });
      const testConfig = { ...settings, mode: 'RAZORPAY_TEST', webhookSecret: 'only-for-tests' };

      const test = createPayments({
        prisma,
        config: testConfig,
        now,
        provider: {
          payment: async () => ({
            id: 'pay_http123',
            order_id: row.orderId,
            amount: row.amountPaise,
            currency: 'INR',
            status: 'captured',
            captured: true,
          }),
        },
      });
      const app = createApp({
        config: testConfig,
        logger,
        runtime: { ready: async () => true, payments: test },
      });

      const web = app.listen(0);

      await new Promise((r) => web.once('listening', r));
      try {
        const endpoint =
          'http://localhost:' + web.address().port + '/api/v1/payments/webhooks/razorpay';

        const body = JSON.stringify({ payload: { payment: { entity: { id: 'pay_http123' } } } });

        const headers = {
          'Content-Type': 'application/json',
          'X-Gateway-Key': settings.gatewaySharedSecret,
          'X-Razorpay-Event-Id': 'evt_http123',
          'X-Razorpay-Signature': '0'.repeat(64),
        };

        let response = await fetch(endpoint, { method: 'POST', headers, body });
        assert.equal(response.status, 401);
        await response.text();
        assert.equal((await pay(g.id)).status, 'READY');
        headers['X-Razorpay-Signature'] = createHmac('sha256', testConfig.webhookSecret)
          .update(body)
          .digest('hex');
        for (let n = 0; n < 2; n++) {
          response = await fetch(endpoint, { method: 'POST', headers, body });
          assert.equal(response.status, 200);
          await response.text();
        }

        assert.equal((await pay(g.id)).status, 'PAID');
        assert.equal(await prisma.paymentInbox.count({ where: { id: 'webhook:evt_http123' } }), 1);
        assert.equal(
          await prisma.paymentOutbox.count({
            where: { dedupeKey: row.attemptId + ':payment.succeeded' },
          }),
          1,
        );
      } finally {
        await new Promise((r) => web.close(r));
      }
    });
    it('keeps the refund pending when provider evidence has the wrong amount', async () => {
      const g = await setup();
      const row = await paid(g);

      await bookings.cancel(g.userId, g.id, { expectedRevision: row.revision });
      await step(g.id);
      await prisma.payment.update({
        where: { bookingId: g.id },
        data: { mode: 'RAZORPAY_TEST', nextAttemptAt: new Date(0) },
      });

      const test = createPayments({
        prisma,
        config: { ...settings, mode: 'RAZORPAY_TEST' },
        now,
        provider: {
          refund: async () => ({
            id: 'rfnd_wrong',
            status: 'processed',
            amount: 1,
            payment_id: (await pay(g.id)).paymentReference,
          }),
        },
      });

      await commands(g.id, test);
      await test.run();
      assert.equal((await pay(g.id)).status, 'REFUND_PENDING');
      assert.equal((await get(g.id)).state, 'REFUND_PENDING');
      assert.equal(
        await prisma.paymentOutbox.count({
          where: { dedupeKey: row.attemptId + ':payment.refunded' },
        }),
        0,
      );
    });
    it('runs the real Kafka command/result consumers and durable outboxes for a full mock booking', async () => {
      const kafka = require('../config/kafka');
      const suffix = randomUUID();

      const commandTopic = 'irctc-payment-test-command-' + suffix;
      const eventTopic = 'irctc-payment-test-result-' + suffix;
      const inventoryTopic = 'irctc-payment-test-inventory-' + suffix;
      const dlqTopic = 'irctc-payment-test-dlq-' + suffix;
      const groupId = 'irctc-payment-test-' + suffix;
      const bookingGroup = 'irctc-payment-booking-test-' + suffix;
      const admin = kafka.admin();
      const producer = kafka.producer();

      const runtime = createRuntime({
        prisma,
        kafka,
        config: { ...settings, groupId, commandTopic, eventTopic, dlqTopic },
        logger,
      });
      const consumer = createConsumer({
        kafka,
        config: {
          ...bookingConfig,
          kafkaGroupId: bookingGroup,
          paymentEventTopic: eventTopic,
          inventoryTopic,
          dlqTopic,
        },
        handler,
        logger,
      });
      const until = async (fn) => {
        const end = Date.now() + 30000;
        while (Date.now() < end) {
          if (await fn()) return;
          await delay(50);
        }

        throw new Error('Kafka workflow timed out');
      };

      try {
        await admin.connect();
        await createTopics(
          admin,
          [commandTopic, eventTopic, inventoryTopic, dlqTopic].map((topic) => ({
            topic,
            numPartitions: 1,
            replicationFactor: 1,
          })),
        );
        await producer.connect();
        await runtime.start();
        await consumer.start();
        await until(() => runtime.consumer.state.ready && consumer.state.ready);
        const g = await setup();
        await step(g.id);

        const publisher = createPublisher({
          prisma: bookingDb,
          logger,
          now,
          send: (event, key) =>
            event.type.startsWith('payment.')
              ? producer.send({
                  topic: commandTopic,
                  acks: -1,
                  messages: [{ key, value: JSON.stringify(event) }],
                })
              : Promise.resolve(),
        });

        await publisher.run({ limit: 1000 });
        await until(async () =>
          Boolean(await prisma.payment.findUnique({ where: { bookingId: g.id } })),
        );
        await work(g.id);
        await payments.simulate(g.userId, g.id, 'success');
        await until(async () => (await get(g.id)).state === 'CONFIRMING');
        await step(g.id);
        assert.equal((await get(g.id)).state, 'CONFIRMED');
        assert.match((await get(g.id)).pnr, /^\d{10}$/);
      } finally {
        await runtime.stop();
        await consumer.stop();
        await producer.disconnect();
        await admin.deleteGroups([groupId, bookingGroup]);
        await admin.deleteTopics({ topics: [commandTopic, eventTopic, inventoryTopic, dlqTopic] });
        await admin.disconnect();
      }
    });
  },
);
