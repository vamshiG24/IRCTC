const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHmac } = require('node:crypto');
const { describe, it, after } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

process.env.PAYMENT_MODE = 'MOCK';
process.env.PAYMENT_EVENT_SECRET = randomBytes(40).toString('hex');
process.env.GATEWAY_SHARED_SECRET = randomBytes(40).toString('hex');
const config = require('../config');
if (!/^\/irctc_payments_test_[a-f0-9]+$/.test(new URL(config.databaseUrl).pathname)) {
  throw new Error('Use an isolated payment test database');
}

const prisma = require('../config/prisma');
const { createPayments } = require('../services/payments');
const { createApp } = require('../app');
const { verifyCheckout } = require('../services/provider');
const { verify } = require('../../shared/paymentContract');
const paymentRoutes = require('../../apigateway/routes/paymentRoutes');
const logger = { info() {}, warn() {}, error() {} };

const settings = {
  ...config,
  mode: 'RAZORPAY_TEST',
  keySecret: randomBytes(40).toString('hex'),
  webhookSecret: randomBytes(40).toString('hex'),
};

async function fixture() {
  const row = await prisma.payment.create({
    data: {
      attemptId: randomUUID(),
      bookingId: randomUUID(),
      userId: randomUUID(),
      commandId: randomUUID(),
      amountPaise: 33000,
      currency: 'INR',
      deadlineAt: new Date(Date.now() + 300000),
      mode: 'RAZORPAY_TEST',
      status: 'READY',
      orderId: 'order_' + randomUUID().replaceAll('-', ''),
    },
  });

  const paymentId = 'pay_' + randomUUID().replaceAll('-', '');

  const state = {
    calls: 0,
    offline: false,
    evidence: {
      id: paymentId,
      order_id: row.orderId,
      amount: row.amountPaise,
      currency: row.currency,
      status: 'captured',
      captured: true,
    },
  };
  const service = createPayments({
    prisma,
    config: settings,
    provider: {
      payment: async () => {
        state.calls++;
        await delay(5);
        if (state.offline) throw new Error('Provider unavailable');
        return { ...state.evidence };
      },
    },
  });
  const body = {
    razorpay_order_id: row.orderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: createHmac('sha256', settings.keySecret)
      .update(row.orderId + '|' + paymentId)
      .digest('hex'),
  };

  const webhookBody = { payload: { payment: { entity: { id: paymentId } } } };
  return {
    row,
    paymentId,
    body,
    state,
    service,
    webhookBody,
    callback: () => service.verifyCheckout(row.userId, row.bookingId, body),
    webhook: (eventId = 'evt_' + paymentId) => service.webhook(webhookBody, eventId),
    current: () => prisma.payment.findUniqueOrThrow({ where: { attemptId: row.attemptId } }),
    events: () => prisma.paymentOutbox.findMany({ where: { bookingId: row.bookingId } }),
  };
}

async function singleSuccess(f) {
  assert.equal((await f.current()).status, 'PAID');
  assert.equal((await f.current()).paymentReference, f.paymentId);
  const events = await f.events();
  assert.equal(events.length, 1);
  assert.equal(events[0].dedupeKey, f.row.attemptId + ':payment.succeeded');
  assert.equal(events[0].payload.type, 'payment.succeeded');
  assert.equal(verify(events[0].payload, settings.paymentEventSecret), true);
  return events[0].id;
}

describe('Razorpay callback and webhook share one durable capture', { timeout: 60000 }, () => {
  after(() => prisma.$disconnect());

  it('checks the checkout HMAC with the API secret and the stored order ID', () => {
    const signature = createHmac('sha256', settings.keySecret)
      .update('order_abc|pay_abc')
      .digest('hex');

    assert.equal(verifyCheckout('order_abc', 'pay_abc', signature, settings.keySecret), true);
    assert.equal(verifyCheckout('order_other', 'pay_abc', signature, settings.keySecret), false);
    assert.equal(verifyCheckout('order_abc', 'pay_other', signature, settings.keySecret), false);
    assert.equal(verifyCheckout('order_abc', 'pay_abc', signature, settings.webhookSecret), false);
    for (const invalid of [null, '', 'x'.repeat(64), signature.slice(1)]) {
      assert.equal(verifyCheckout('order_abc', 'pay_abc', invalid, settings.keySecret), false);
    }
  });

  it('accepts callback first, then webhook, and retains the same success event', async () => {
    const f = await fixture();
    assert.deepEqual(await f.callback(), { verified: true, status: 'PAID' });
    const id = await singleSuccess(f);
    await f.webhook();
    await f.webhook('evt_another_' + f.paymentId);
    await f.callback();
    assert.equal(await singleSuccess(f), id);
  });

  it('accepts webhook first, then callback, including when the provider becomes unavailable', async () => {
    const f = await fixture();
    await f.webhook();
    const id = await singleSuccess(f);
    f.state.offline = true;
    assert.deepEqual(await f.callback(), { verified: true, status: 'PAID' });
    await f.webhook();
    assert.equal(f.state.calls, 1);
    assert.equal(await singleSuccess(f), id);
  });

  it('serializes simultaneous callbacks, duplicate webhook IDs, and distinct webhook IDs', async () => {
    const f = await fixture();
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        i % 3 === 0
          ? f.callback()
          : f.webhook(i % 3 === 1 ? 'evt_same_' + f.paymentId : 'evt_' + i + f.paymentId),
      ),
    );
    await singleSuccess(f);
    assert.equal(await prisma.paymentInbox.count({ where: { id: 'callback:' + f.paymentId } }), 1);
    assert.equal(
      await prisma.paymentInbox.count({ where: { id: 'webhook:evt_same_' + f.paymentId } }),
      1,
    );
  });

  it('rejects invalid signatures, other owners, other orders, and client-supplied amounts before provider lookup', async () => {
    const f = await fixture();
    await assert.rejects(
      f.service.verifyCheckout(f.row.userId, f.row.bookingId, {
        ...f.body,
        razorpay_signature: '0'.repeat(64),
      }),
      (e) => e.statusCode === 400,
    );
    await assert.rejects(
      f.service.verifyCheckout(randomUUID(), f.row.bookingId, f.body),
      (e) => e.statusCode === 404,
    );
    await assert.rejects(
      f.service.verifyCheckout(f.row.userId, f.row.bookingId, {
        ...f.body,
        razorpay_order_id: 'order_other',
      }),
      (e) => e.statusCode === 409,
    );
    await assert.rejects(
      f.service.verifyCheckout(f.row.userId, f.row.bookingId, { ...f.body, amountPaise: 1 }),
      (e) => e.name === 'ZodError',
    );
    assert.equal(f.state.calls, 0);
    assert.equal((await f.current()).status, 'READY');
    assert.equal((await f.events()).length, 0);
  });

  it('rejects mismatched provider payment, order, amount, and currency evidence', async () => {
    for (const mismatch of [
      { id: 'pay_other' },
      { order_id: 'order_other' },
      { amount: 1 },
      { currency: 'USD' },
    ]) {
      const f = await fixture();
      Object.assign(f.state.evidence, mismatch);
      await assert.rejects(f.callback());
      assert.equal((await f.current()).status, 'READY');
      assert.equal((await f.events()).length, 0);
      assert.equal(await prisma.paymentInbox.count({ where: { bookingId: f.row.bookingId } }), 0);
    }
  });

  it('leaves authorized-only callbacks retryable until actual capture', async () => {
    const f = await fixture();
    Object.assign(f.state.evidence, { status: 'authorized', captured: false });
    assert.deepEqual(await f.callback(), { verified: false, status: 'READY' });
    assert.equal((await f.events()).length, 0);
    assert.equal(await prisma.paymentInbox.count({ where: { id: 'callback:' + f.paymentId } }), 0);
    Object.assign(f.state.evidence, { status: 'captured', captured: true });
    await f.callback();
    await singleSuccess(f);
  });

  it('does not accept a captured label without the provider captured flag', async () => {
    const f = await fixture();
    f.state.evidence.captured = false;
    assert.equal((await f.callback()).verified, false);
    assert.equal((await f.current()).status, 'READY');
    assert.equal((await f.events()).length, 0);
  });

  it('leaves no partial capture on provider failure and can recover through the webhook', async () => {
    const f = await fixture();
    f.state.offline = true;
    await assert.rejects(f.callback());
    assert.equal((await f.current()).status, 'READY');
    assert.equal((await f.events()).length, 0);
    f.state.offline = false;
    await f.webhook();
    await f.callback();
    await singleSuccess(f);
  });

  it('rolls back capture if the success outbox cannot be committed', async () => {
    const f = await fixture();

    const brokenPrisma = {
      ...prisma,
      $transaction: (fn) =>
        prisma.$transaction((db) =>
          fn(
            new Proxy(db, {
              get(target, key) {
                if (key === 'paymentOutbox') {
                  return {
                    upsert: async () => {
                      throw new Error('Outbox unavailable');
                    },
                  };
                }

                return target[key];
              },
            }),
          ),
        ),
    };
    const broken = createPayments({
      prisma: brokenPrisma,
      config: settings,
      provider: { payment: async () => f.state.evidence },
    });

    await assert.rejects(broken.verifyCheckout(f.row.userId, f.row.bookingId, f.body));
    assert.equal((await f.current()).status, 'READY');
    assert.equal((await f.events()).length, 0);
    assert.equal(await prisma.paymentInbox.count({ where: { bookingId: f.row.bookingId } }), 0);
    await f.webhook();
    await singleSuccess(f);
  });

  it('recognizes late capture for saga compensation without rejecting real funds', async () => {
    const f = await fixture();
    await prisma.payment.update({
      where: { attemptId: f.row.attemptId },
      data: { cancelled: true, status: 'FAILED', deadlineAt: new Date(0) },
    });
    await f.callback();
    await f.webhook();
    await singleSuccess(f);
  });

  it('does not overwrite refund state or allow a second capture reference', async () => {
    const f = await fixture();
    await f.callback();
    for (const status of ['REFUND_PENDING', 'REFUND_PAUSED', 'REFUNDED']) {
      await prisma.payment.update({
        where: { attemptId: f.row.attemptId },
        data: { status, refundCommandId: randomUUID() },
      });
      assert.deepEqual(await f.callback(), { verified: true, status });
      await f.webhook('evt_' + status + f.paymentId);
      assert.equal((await f.current()).status, status);
    }

    const other = 'pay_other' + randomUUID().replaceAll('-', '');

    const otherBody = {
      ...f.body,
      razorpay_payment_id: other,
      razorpay_signature: createHmac('sha256', settings.keySecret)
        .update(f.row.orderId + '|' + other)
        .digest('hex'),
    };

    await assert.rejects(
      f.service.verifyCheckout(f.row.userId, f.row.bookingId, otherBody),
      (e) => e.statusCode === 409,
    );
    f.state.evidence.id = other;
    await assert.rejects(
      f.service.webhook({ payload: { payment: { entity: { id: other } } } }, 'evt_other' + other),
      (e) => e.code === 'MULTIPLE_CAPTURE_REFERENCES',
    );
    assert.equal((await f.events()).length, 1);
  });

  it('keeps callback verification disabled for local mock mode', async () => {
    const f = await fixture();
    const mock = createPayments({ prisma, config: { ...settings, mode: 'MOCK' } });
    await assert.rejects(
      mock.verifyCheckout(f.row.userId, f.row.bookingId, f.body),
      (e) => e.statusCode === 404,
    );
    assert.equal((await f.events()).length, 0);
  });

  it('requires gateway identity and returns 202 pending, then 200 for verified HTTP callbacks', async () => {
    const f = await fixture();

    const server = createApp({
      config: settings,
      logger,
      runtime: { ready: async () => true, payments: f.service },
    }).listen(0);

    await new Promise((resolve) => server.once('listening', resolve));

    const url =
      'http://localhost:' +
      server.address().port +
      '/api/v1/payments/bookings/' +
      f.row.bookingId +
      '/verify';

    const headers = { 'Content-Type': 'application/json' };

    const post = async (body = f.body) => {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };

    try {
      assert.equal((await post()).status, 403);
      headers['X-Gateway-Key'] = settings.gatewaySharedSecret;
      assert.equal((await post()).status, 401);
      headers['X-User-ID'] = randomUUID();
      headers['X-Session-ID'] = randomUUID();
      assert.equal((await post()).status, 404);
      headers['X-User-ID'] = f.row.userId;
      assert.equal((await post({ ...f.body, razorpay_signature: '0'.repeat(64) })).status, 400);
      Object.assign(f.state.evidence, { status: 'authorized', captured: false });
      const pending = await post();
      assert.equal(pending.status, 202);
      assert.equal(pending.body.data.verified, false);
      Object.assign(f.state.evidence, { status: 'captured', captured: true });
      const captured = await post();
      assert.equal(captured.status, 200);
      assert.deepEqual(captured.body.data, { verified: true, status: 'PAID' });
      await singleSuccess(f);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('routes checkout verification through gateway authentication', () => {
    const calls = [];

    const route = paymentRoutes({
      authenticate: (req, res, next) => {
        calls.push('authenticate');
        next();
      },
      authorizeAdmin: () => assert.fail('Owner callback does not require ADMIN'),
      paymentProxy: { middleware: () => calls.push('proxy') },
    });

    route(
      { method: 'POST', path: '/api/v1/payments/bookings/' + randomUUID() + '/verify' },
      {},
      () => assert.fail('Expected payment route'),
    );
    assert.deepEqual(calls, ['authenticate', 'proxy']);
  });
});
