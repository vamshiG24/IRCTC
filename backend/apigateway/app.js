const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const requireAuth = require('./middleware/requireAuth');
const rateLimit = require('./middleware/rateLimit');
const requestContext = require('./middleware/requestContext');
const trustedOrigin = require('./middleware/trustedOrigin');
const errorHandler = require('./middleware/errorHandler');
const userRoutes = require('./routes/userRoutes');
const adminRoutes = require('./routes/adminRoutes');
const searchRoutes = require('./routes/searchRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');
const bookingRoutes = require('./routes/bookingRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const requireAdmin = require('./middleware/requireAdmin');
const sanitizeHeaders = require('./middleware/sanitizeHeaders');
const { createUserServiceProxy } = require('./services/userServiceProxy');

// Builds the gateway, the only entry point for browsers. Each request is cleaned, checked and rate
// limited before it is passed to a service.
function createApp({ config, redisClient, logger, rateLimitPrefix = 'apigateway:rate-limit:' }) {
  if (!config.accessTokenSecret || config.accessTokenSecret.length < 32) {
    throw new Error('Configure ACCESS_TOKEN_SECRET with at least 32 characters');
  }

  if (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32) {
    throw new Error('Configure GATEWAY_SHARED_SECRET with at least 32 characters');
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(sanitizeHeaders(config));
  app.use(requestContext(logger));
  app.use(helmet());
  const allowedOrigins = new Set([config.frontendOrigin, config.apiOrigin]);
  app.use(trustedOrigin(allowedOrigins));
  app.use(
    cors({
      credentials: true,
      exposedHeaders: ['X-Request-ID', 'Retry-After', 'RateLimit', 'RateLimit-Policy'],
      // Only the configured websites may call the API from a browser. Tools without an Origin
      // header are allowed.
      origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
    }),
  );

  const proxy = createUserServiceProxy({ config, logger });
  app.locals.userProxy = proxy;

  const adminProxy = createUserServiceProxy({
    config: { ...config, userServiceUrl: config.adminServiceUrl },
    logger,
    serviceName: 'Admin service',
  });

  app.locals.adminProxy = adminProxy;

  const searchProxy = createUserServiceProxy({
    config: { ...config, userServiceUrl: config.searchServiceUrl, upstreamHealthPath: '/ready' },
    logger,
    serviceName: 'Search service',
  });

  app.locals.searchProxy = searchProxy;

  const inventoryProxy = createUserServiceProxy({
    config: { ...config, userServiceUrl: config.inventoryServiceUrl, upstreamHealthPath: '/ready' },
    logger,
    serviceName: 'Inventory service',
  });

  app.locals.inventoryProxy = inventoryProxy;

  const bookingProxy = createUserServiceProxy({
    config: { ...config, userServiceUrl: config.bookingServiceUrl, upstreamHealthPath: '/ready' },
    logger,
    serviceName: 'Booking service',
  });

  app.locals.bookingProxy = bookingProxy;

  const paymentProxy = createUserServiceProxy({
    config: { ...config, userServiceUrl: config.paymentServiceUrl, upstreamHealthPath: '/ready' },
    logger,
    serviceName: 'Payment service',
  });

  app.locals.paymentProxy = paymentProxy;
  // A simple page that shows the gateway is running.
  app.get('/', (req, res) =>
    res.json({ message: 'IRCTC API gateway is running', service: 'apigateway' }),
  );
  // Docker calls this to check that the process is alive.
  app.get('/health', (req, res) => res.json({ status: 'ok', service: 'apigateway' }));
  // Ready means Redis and every service behind the gateway are healthy.
  app.get('/ready', async (req, res) => {
    const upstreamHealthy =
      redisClient.isReady &&
      proxy.state() !== 'open' &&
      adminProxy.state() !== 'open' &&
      (await proxy.checkHealth()) &&
      (await adminProxy.checkHealth()) &&
      searchProxy.state() !== 'open' &&
      (await searchProxy.checkHealth()) &&
      inventoryProxy.state() !== 'open' &&
      (await inventoryProxy.checkHealth()) &&
      bookingProxy.state() !== 'open' &&
      (await bookingProxy.checkHealth()) &&
      paymentProxy.state() !== 'open' &&
      (await paymentProxy.checkHealth());

    const ready = Boolean(upstreamHealthy);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'unavailable',
      service: 'apigateway',
      userserviceCircuit: proxy.state(),
      adminserviceCircuit: adminProxy.state(),
      searchserviceCircuit: searchProxy.state(),
      inventoryserviceCircuit: inventoryProxy.state(),
    });
  });
  // Without Redis, logins cannot be checked, so requests are refused instead of let through.
  app.use((req, res, next) =>
    redisClient.isReady
      ? next()
      : res.status(503).json({
          error: {
            message: 'Gateway authentication and rate limiting are temporarily unavailable',
          },
        }),
  );
  app.use(
    rateLimit({
      redisClient,
      prefix: `${rateLimitPrefix}global:`,
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
    }),
  );
  app.use(cookieParser());
  // Rejects addresses like "//other-site.com", which could be misread as another host.
  app.use((req, res, next) => {
    if (!req.originalUrl.startsWith('/') || req.originalUrl.startsWith('//')) {
      return res.status(400).json({ error: { message: 'Invalid request target' } });
    }

    return next();
  });
  // Preserve JSON/form bytes exactly, including Google credentials, for the downstream parser.
  app.use(express.raw({ type: () => true, limit: '64kb' }));

  const authLimiter = rateLimit({
    redisClient,
    prefix: `${rateLimitPrefix}auth:`,
    windowMs: config.authRateLimitWindowMs,
    limit: config.authRateLimitMax,
  });
  const authorizeAdmin = requireAdmin({
    authenticate: requireAuth({ config, redisClient }),
    userProxy: proxy,
  });

  app.use(searchRoutes({ authorizeAdmin, searchProxy }));
  app.use(inventoryRoutes({ authorizeAdmin, inventoryProxy }));
  app.use(
    paymentRoutes({
      authorizeAdmin,
      authenticate: requireAuth({ config, redisClient }),
      paymentProxy,
    }),
  );
  app.use(
    bookingRoutes({
      authorizeAdmin,
      authenticate: requireAuth({ config, redisClient }),
      bookingProxy,
    }),
  );
  app.use(adminRoutes({ authorizeAdmin, adminProxy }));
  app.use(
    userRoutes({
      config,
      authenticate: requireAuth({ config, redisClient }),
      authorizeAdmin,
      optionalAuthenticate: requireAuth({ config, redisClient, optional: true }),
      authLimiter,
      proxy,
    }),
  );
  // No route matched.
  app.use((req, res) => res.status(404).json({ error: { message: 'Gateway route not found' } }));
  app.use(errorHandler(logger));
  return app;
}

module.exports = { createApp };
