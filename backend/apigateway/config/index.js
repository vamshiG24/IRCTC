const path = require('node:path');
const { withServiceHost } = require('../../shared/serviceUrls');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

// Reads a whole number from the settings and stops at startup if it is wrong.
function integer(name, fallback, max = Number.MAX_SAFE_INTEGER) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a positive integer up to ${max}`);
  }

  return value;
}

// Reads a service address and rejects anything other than a plain http(s) origin.
function origin(name, fallback) {
  const value = new URL(process.env[name] || fallback);
  if (
    !['http:', 'https:'].includes(value.protocol) ||
    value.username ||
    value.password ||
    value.pathname !== '/' ||
    value.search ||
    value.hash
  ) {
    throw new Error(
      `${name} must be an HTTP(S) origin without credentials, paths, or query parameters`,
    );
  }

  return value.origin;
}

const port = integer('PORT', 3000, 65535);
module.exports = {
  port,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  apiOrigin: origin('API_ORIGIN', `http://localhost:${port}`),
  frontendOrigin: origin('FRONTEND_ORIGIN', 'http://localhost:5173'),
  userServiceUrl: origin('USER_SERVICE_URL', 'http://localhost:3001'),
  adminServiceUrl: origin('ADMIN_SERVICE_URL', 'http://localhost:3003'),
  searchServiceUrl: origin('SEARCH_SERVICE_URL', 'http://localhost:3004'),
  inventoryServiceUrl: origin('INVENTORY_SERVICE_URL', 'http://localhost:3005'),
  bookingServiceUrl: origin('BOOKING_SERVICE_URL', 'http://localhost:3006'),
  paymentServiceUrl: origin('PAYMENT_SERVICE_URL', 'http://localhost:3007'),
  redisUrl: withServiceHost(
    process.env.REDIS_URL,
    process.env.REDIS_HOST,
    process.env.REDIS_INTERNAL_PORT,
  ),
  accessTokenSecret: process.env.ACCESS_TOKEN_SECRET,
  gatewaySharedSecret: process.env.GATEWAY_SHARED_SECRET,
  trustProxy: process.env.TRUST_PROXY?.trim() || false,
  rateLimitWindowMs: integer('RATE_LIMIT_WINDOW_MS', 60000),
  rateLimitMax: integer('RATE_LIMIT_MAX', 120),
  authRateLimitWindowMs: integer('AUTH_RATE_LIMIT_WINDOW_MS', 900000),
  authRateLimitMax: integer('AUTH_RATE_LIMIT_MAX', 30),
  upstreamTimeoutMs: integer('UPSTREAM_TIMEOUT_MS', 15000),
  upstreamMaxResponseBytes: integer('UPSTREAM_MAX_RESPONSE_BYTES', 2097152),
  upstreamMaxConcurrent: integer('UPSTREAM_MAX_CONCURRENT', 100),
  circuitErrorThresholdPercent: integer('CIRCUIT_ERROR_THRESHOLD_PERCENT', 50, 100),
  circuitMinRequests: integer('CIRCUIT_MIN_REQUESTS', 5),
  circuitResetTimeoutMs: integer('CIRCUIT_RESET_TIMEOUT_MS', 10000),
  circuitWindowMs: integer('CIRCUIT_WINDOW_MS', 10000),
};
