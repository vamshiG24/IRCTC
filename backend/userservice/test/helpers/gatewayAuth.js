const { randomBytes } = require('node:crypto');
const requireAuth = require('../../../apigateway/middleware/requireAuth');
const { createGatewayContext, requireGatewayUser } = require('../../../shared/gatewayIdentity');

// Exercise the gateway's real verifier in controller tests without a second HTTP hop.
// The real-auth gateway suite separately covers proxying these headers over HTTP.
module.exports = ({ config, redisClient, optional = false }) => {
  const secret = randomBytes(48).toString('hex');
  const authenticate = requireAuth({ config, redisClient, optional });
  const context = createGatewayContext({ gatewaySharedSecret: secret, requireGateway: true });
  return (req, res, next) =>
    authenticate(req, res, () => {
      delete req.headers['x-user-id'];
      delete req.headers['x-session-id'];
      if (req.auth) {
        req.headers['x-user-id'] = req.auth.userId;
        req.headers['x-session-id'] = req.auth.sessionId;
      }

      req.headers['x-gateway-key'] = secret;
      context(req, res, () => (optional ? next() : requireGatewayUser(req, res, next)));
    });
};
