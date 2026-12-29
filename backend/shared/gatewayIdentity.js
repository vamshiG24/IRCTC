const { timingSafeEqual } = require('node:crypto');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const FORWARDED_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
];

// Internal services trust gateway identity; the gateway owns access JWT/session checks.
function createGatewayContext(config) {
  return (req, res, next) => {
    delete req.auth;
    req.gatewayVerified = false;
    const provided = req.get('X-Gateway-Key');
    const expected = config.gatewaySharedSecret;

    const trusted =
      typeof provided === 'string' &&
      typeof expected === 'string' &&
      expected.length >= 32 &&
      Buffer.byteLength(provided) === Buffer.byteLength(expected) &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(expected));

    if (!trusted) {
      for (const header of [
        ...FORWARDED_HEADERS,
        'x-user-id',
        'x-session-id',
        'x-user-role',
        'x-request-id',
      ]) {
        delete req.headers[header];
      }

      if (config.requireGateway && req.path !== '/health') {
        return res
          .status(403)
          .json({ error: { message: 'Use the API gateway to access this service' } });
      }

      return next();
    }

    req.gatewayVerified = true;
    const requestId = req.get('X-Request-ID');
    if (typeof requestId === 'string' && UUID.test(requestId)) req.requestId = requestId;
    const userId = req.get('X-User-ID');
    const sessionId = req.get('X-Session-ID');
    if (
      typeof userId === 'string' &&
      UUID.test(userId) &&
      typeof sessionId === 'string' &&
      UUID.test(sessionId)
    ) {
      req.auth = { userId, sessionId };
      const role = req.get('X-User-Role');
      if (['USER', 'ADMIN'].includes(role)) req.auth.role = role;
    }

    return next();
  };
}

// Allows only requests that came through the gateway for a signed-in user.
function requireGatewayUser(req, res, next) {
  if (!req.gatewayVerified || !req.auth) {
    return res
      .status(401)
      .json({ error: { message: 'Authenticated gateway identity is required' } });
  }

  return next();
}

// Allows only requests that came through the gateway for an admin.
function requireGatewayAdmin(req, res, next) {
  return requireGatewayUser(req, res, () => {
    if (req.auth.role !== 'ADMIN') {
      return res.status(403).json({ error: { message: 'Admin access is required' } });
    }

    return next();
  });
}

module.exports = { createGatewayContext, requireGatewayUser, requireGatewayAdmin };
