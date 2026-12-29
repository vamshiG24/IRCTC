const express = require('express');
const helmet = require('helmet');
const { ZodError, z } = require('zod');
const { createGatewayContext, requireGatewayAdmin } = require('../shared/gatewayIdentity');

// Builds the Express app. Passing in the runtime lets one process or many workers serve it.
function createApp({ config, runtime, logger }) {
  if (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32) {
    throw new Error('Configure the gateway shared secret');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.gatewayTrustedProxy || false);
  app.use(helmet());
  // Docker calls this to check that the process is alive.
  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'searchservice' }));
  // The gateway calls this to check that the service can do its work.
  app.get('/ready', async (req, res) => {
    const ready = await runtime.ready();
    res
      .status(ready ? 200 : 503)
      .json({ status: ready ? 'ready' : 'unavailable', service: 'searchservice' });
  });
  app.use(createGatewayContext({ ...config, requireGateway: true }));
  // Search answers contain live seat counts, so they must not be cached.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.requestId) res.set('X-Request-ID', req.requestId);
    next();
  });
  const router = express.Router();
  // Refuses searches until the index is complete, instead of showing missing trains.
  router.use(async (req, res, next) => {
    if (req.method === 'GET' && !(await runtime.ready())) {
      return res
        .status(503)
        .json({ error: { message: 'Search is initializing or temporarily unavailable' } });
    }

    return next();
  });

  // Wraps a query: sends the result as JSON, and passes failures to the error handler.
  function get(handler) {
    return async (req, res, next) => {
      try {
        res.json(await handler(req));
      } catch (error) {
        next(error);
      }
    };
  }

  // Finds stations by name, city or code.
  router.get(
    '/stations',
    get((req) => runtime.queries.stations(req.query)),
  );
  // Autocomplete for the search form.
  router.get(
    '/locations',
    get((req) => runtime.queries.locations(req.query)),
  );
  // Finds trains between two places on a date.
  router.get(
    '/trains',
    get((req) => runtime.queries.trains(req.query)),
  );
  // Looks up one train by its number.
  router.get(
    '/trains/:trainNumber',
    get((req) => runtime.queries.trainDetails(req.params.trainNumber)),
  );
  // Rebuilds the search index in the background (admin).
  router.post(
    '/reindex',
    requireGatewayAdmin,
    express.json({ limit: '1kb' }),
    async (req, res, next) => {
      try {
        z.object({})
          .strict()
          .parse(req.body ?? {});
        const queued = await runtime.reindex();
        res.status(202).json({ message: 'Search rebuild queued', queuedJobs: queued });
      } catch (error) {
        next(error);
      }
    },
  );
  app.use('/api/v1/search', router);
  // No route matched.
  app.use((req, res) => res.status(404).json({ error: { message: 'Search route not found' } }));
  // Turns errors into JSON. Server faults are described only in general words.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({
        error: {
          message: 'Invalid search request',
          details: error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
    }

    let status = error.statusCode || 503;
    let message = status < 500 ? error.message : 'Search is temporarily unavailable';
    if (error.type === 'entity.parse.failed') {
      status = 400;
      message = 'Invalid JSON body';
    }

    if (error.type === 'entity.too.large') {
      status = 413;
      message = 'Request body is too large';
    }

    if (status >= 500) logger.error('Search request failed', { requestId: req.requestId });
    return res.status(status).json({ error: { message } });
  });
  return app;
}

module.exports = { createApp };
