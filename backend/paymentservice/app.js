const express = require('express');
const helmet = require('helmet');
const { z, ZodError } = require('zod');

const {
  createGatewayContext,
  requireGatewayUser,
  requireGatewayAdmin,
} = require('../shared/gatewayIdentity');

const { verifyWebhook } = require('./services/provider');

// Builds the Express app. The webhook needs the raw request body, because its signature covers the
// exact bytes.
function createApp({ config, runtime, logger }) {
  if (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32) {
    throw new Error('Configure gateway key');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.gatewayTrustedProxy || false);
  app.use(helmet());
  // Payment data must never be cached.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Wraps a route so that a failed promise reaches the error handler.
  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

  // Docker calls this to check that the process is alive.
  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'paymentservice' }));
  // The gateway calls this to check that the service can do its work.
  app.get(
    '/ready',
    handle(async (req, res) => {
      const ok = await runtime.ready();
      res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'unavailable' });
    }),
  );
  app.use(createGatewayContext({ ...config, requireGateway: true }));
  // Razorpay reports payment results here. The signature is checked before the body is read as
  // JSON.
  app.post(
    '/api/v1/payments/webhooks/razorpay',
    express.raw({ type: 'application/json', limit: '64kb' }),
    handle(async (req, res) => {
      if (config.mode !== 'RAZORPAY_TEST') return res.sendStatus(404);
      if (
        !Buffer.isBuffer(req.body) ||
        !verifyWebhook(req.body, req.get('X-Razorpay-Signature'), config.webhookSecret)
      ) {
        return res.status(401).json({ error: { message: 'Invalid webhook signature' } });
      }

      let event;
      try {
        event = JSON.parse(req.body);
      } catch {
        return res.sendStatus(400);
      }

      await runtime.payments.webhook(event, req.get('X-Razorpay-Event-Id'));
      res.json({ received: true });
    }),
  );
  app.use(requireGatewayUser);
  app.use(express.json({ limit: '4kb' }));
  // Returns the payment status of the user's booking.
  app.get(
    '/api/v1/payments/bookings/:id',
    handle(async (req, res) =>
      res.json({ data: await runtime.payments.get(req.auth.userId, req.params.id) }),
    ),
  );
  // Checks the result of the Razorpay checkout.
  app.post(
    '/api/v1/payments/bookings/:id/verify',
    handle(async (req, res) => {
      const data = await runtime.payments.verifyCheckout(req.auth.userId, req.params.id, req.body);
      res.status(data.verified ? 200 : 202).json({ data });
    }),
  );
  // Pretends that a payment succeeded or failed. For demos only.
  app.post(
    '/api/v1/payments/bookings/:id/mock',
    handle(async (req, res) => {
      const body = z
        .object({ outcome: z.enum(['success', 'failure']) })
        .strict()
        .parse(req.body);

      res.json(await runtime.payments.simulate(req.auth.userId, req.params.id, body.outcome));
    }),
  );
  // Lets an admin repair a payment by looking up its real order at Razorpay.
  app.post(
    '/api/v1/payments/admin/reconcile',
    requireGatewayAdmin,
    handle(async (req, res) => {
      const body = z.object({ attemptId: z.uuid(), orderId: z.string() }).strict().parse(req.body);
      res.json(await runtime.payments.reconcile(body.attemptId, body.orderId));
    }),
  );
  // No route matched.
  app.use((req, res) => res.sendStatus(404));
  // Turns errors into JSON. Server faults are described only in general words.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);

    const status =
      error instanceof ZodError || error.type === 'entity.parse.failed'
        ? 400
        : error.type === 'entity.too.large'
          ? 413
          : error.statusCode || 503;

    if (status >= 500) logger.error('Payment request failed', { requestId: req.requestId });
    res.status(status).json({
      error: { message: status >= 500 ? 'Payment temporarily unavailable' : error.message },
    });
  });
  return app;
}

module.exports = { createApp };
