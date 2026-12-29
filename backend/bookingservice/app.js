const express = require('express');
const helmet = require('helmet');
const { ZodError } = require('zod');

const {
  createGatewayContext,
  requireGatewayUser,
  requireGatewayAdmin,
} = require('../shared/gatewayIdentity');

// Builds the Express app. Passing in the runtime lets the tests use their own database.
function createApp({ config, runtime, logger }) {
  if (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32) {
    throw new Error('Configure gateway key');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.gatewayTrustedProxy || false);
  app.use(helmet());
  // Docker calls this to check that the process is alive.
  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'bookingservice' }));
  // The gateway calls this to check that the service can do its work.
  app.get('/ready', async (req, res) => {
    const ready = await runtime.ready();
    res
      .status(ready ? 200 : 503)
      .json({ status: ready ? 'ready' : 'unavailable', service: 'bookingservice' });
  });
  app.use(createGatewayContext({ ...config, requireGateway: true }));

  // Wraps a route so that a failed promise reaches the error handler.
  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

  // Internal only: the gateway forwards /api/v1 routes, never /internal.
  app.post(
    '/internal/users/:id/cancel-bookings',
    handle(async (req, res) => res.json(await runtime.bookings.cancelAllForUser(req.params.id))),
  );
  app.use(requireGatewayUser);
  // Personal data must not be cached. The request ID is returned for support.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.requestId) res.set('X-Request-ID', req.requestId);
    next();
  });
  app.use(express.json({ limit: '16kb' }));
  // Creates a booking. 202 means "accepted, seats are being reserved"; 200 means this request was
  // already received earlier.
  app.post(
    '/api/v1/bookings',
    handle(async (req, res) => {
      if (!(await runtime.ready())) {
        return res.status(503).json({ error: { message: 'Booking is temporarily unavailable' } });
      }

      const result = await runtime.bookings.create(
        req.auth.userId,
        req.get('Idempotency-Key'),
        req.body,
      );

      res.status(result.meta.replayed ? 200 : 202).json(result);
    }),
  );
  // Lists the user's own bookings.
  app.get(
    '/api/v1/bookings',
    handle(async (req, res) => res.json(await runtime.bookings.list(req.auth.userId, req.query))),
  );
  // Lists fare rules (admin).
  app.get(
    '/api/v1/bookings/fares',
    requireGatewayAdmin,
    handle(async (req, res) => res.json(await runtime.fares.list())),
  );
  // Adds a fare rule (admin).
  app.post(
    '/api/v1/bookings/fares',
    requireGatewayAdmin,
    handle(async (req, res) =>
      res.status(201).json(await runtime.fares.create(req.auth.userId, req.body)),
    ),
  );
  // Returns the ticket of a confirmed booking.
  app.get(
    '/api/v1/bookings/:id/ticket',
    handle(async (req, res) =>
      res.json(await runtime.bookings.ticket(req.auth.userId, req.params.id)),
    ),
  );
  // Returns one booking of the user.
  app.get(
    '/api/v1/bookings/:id',
    handle(async (req, res) =>
      res.json(await runtime.bookings.get(req.auth.userId, req.params.id)),
    ),
  );
  // Starts a cancellation. The refund follows in the background.
  app.post(
    '/api/v1/bookings/:id/cancel',
    handle(async (req, res) =>
      res.status(202).json(await runtime.bookings.cancel(req.auth.userId, req.params.id, req.body)),
    ),
  );
  // No route matched.
  app.use((req, res) => res.status(404).json({ error: { message: 'Booking route not found' } }));
  // Turns errors into JSON. Server faults are described only in general words.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({
        error: {
          message: 'Invalid booking request',
          details: error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
    }

    let status = error.statusCode || 503;
    let message = status < 500 ? error.message : 'Booking is temporarily unavailable';
    if (error.type === 'entity.parse.failed') {
      status = 400;
      message = 'Invalid JSON';
    }

    if (error.type === 'entity.too.large') {
      status = 413;
      message = 'Request too large';
    }

    if (status >= 500) logger.error('Booking request failed', { requestId: req.requestId });
    res.status(status).json({ error: { message } });
  });
  return app;
}

module.exports = { createApp };
