const express = require('express');
const helmet = require('helmet');
const { ZodError } = require('zod');
const { createGatewayContext, requireGatewayAdmin } = require('../shared/gatewayIdentity');

// Builds the Express app. Passing in the clock lets the tests control time.
function createApp({ config, runtime, logger, prisma, now }) {
  if (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32) {
    throw new Error('Configure the gateway shared secret');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.gatewayTrustedProxy || false);
  app.use(helmet());
  // Docker calls this to check that the process is alive.
  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'inventoryservice' }));
  // The gateway calls this to check that the service can do its work.
  app.get('/ready', async (req, res) => {
    const ready = await runtime.ready();
    res
      .status(ready ? 200 : 503)
      .json({ status: ready ? 'ready' : 'unavailable', service: 'inventoryservice' });
  });
  if (prisma) {
    app.use('/internal/inventory', require('./routes/searchSnapshot')({ prisma, config }));
  }

  if (prisma) {
    app.use('/internal/bookings', require('./routes/bookingHolds')({ prisma, config, now }));
  }

  app.use(createGatewayContext({ ...config, requireGateway: true }));
  // Seat counts change quickly, so they must not be cached.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.requestId) res.set('X-Request-ID', req.requestId);
    next();
  });
  const route = express.Router();

  // Wraps a route: sends the result as JSON, and passes failures to the error handler.
  const handle = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      next(error);
    }
  };

  // Refuses requests until the seat data is complete. No answer is better than a wrong one.
  route.use(async (req, res, next) => {
    if (!(await runtime.ready())) {
      return res
        .status(503)
        .json({ error: { message: 'Inventory is initializing or temporarily unavailable' } });
    }

    next();
  });
  // Seat counts per class for a schedule and date.
  route.get(
    '/availability',
    handle((req) => runtime.availability.availability(req.query)),
  );
  // Every seat of one class with its current state.
  route.get(
    '/seat-map',
    handle((req) => runtime.availability.seatMap(req.query)),
  );
  // One train run with its stops and coaches.
  route.get(
    '/runs/:id',
    handle((req) => runtime.availability.details(req.params.id)),
  );
  // Seat counts for a known run.
  route.get(
    '/runs/:id/availability',
    handle((req) => runtime.availability.byRun(req.params.id, req.query)),
  );
  // Cancels a whole train run (admin).
  route.post(
    '/runs/:id/cancel',
    requireGatewayAdmin,
    express.json({ limit: '1kb' }),
    handle((req) =>
      runtime.runs.cancel(req.params.id, req.body, {
        userId: req.auth.userId,
        requestId: req.requestId,
      }),
    ),
  );
  app.use('/api/v1/inventory', route);
  // No route matched.
  app.use((req, res) => res.status(404).json({ error: { message: 'Inventory route not found' } }));
  // Turns errors into JSON. Server faults are described only in general words.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({
        error: {
          message: 'Invalid inventory request',
          details: error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
    }

    let status = error.statusCode || 503;
    let message = status < 500 ? error.message : 'Inventory is temporarily unavailable';
    if (error.type === 'entity.parse.failed') {
      status = 400;
      message = 'Invalid JSON body';
    }

    if (error.type === 'entity.too.large') {
      status = 413;
      message = 'Request body is too large';
    }

    if (status >= 500) {
      res.set('Retry-After', '2');
      logger.error('Inventory request failed', { requestId: req.requestId });
    }

    return res.status(status).json({ error: { message } });
  });
  return app;
}

module.exports = { createApp };
