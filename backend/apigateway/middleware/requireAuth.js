const jwt = require('jsonwebtoken');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

// Checks who is calling. The signed access token proves the identity; the session in Redis proves
// the user has not logged out since the token was issued.
function requireAuth({ config, redisClient, optional = false }) {
  return async (req, res, next) => {
    delete req.auth;
    const token = req.cookies?.accessToken;
    let claims;
    try {
      if (typeof token !== 'string' || !token || token.length > 4096) {
        throw new Error('Missing token');
      }

      claims = jwt.verify(token, config.accessTokenSecret, {
        algorithms: ['HS256'],
        issuer: 'irctc-userservice',
        audience: 'irctc-api',
      });
      if (
        !claims ||
        typeof claims !== 'object' ||
        claims.tokenType !== 'access' ||
        typeof claims.sub !== 'string' ||
        typeof claims.sid !== 'string' ||
        typeof claims.jti !== 'string' ||
        !UUID.test(claims.sub) ||
        !UUID.test(claims.sid) ||
        !UUID.test(claims.jti) ||
        !Number.isInteger(claims.exp)
      ) {
        throw new Error('Invalid claims');
      }
    } catch {
      if (optional) return next();
      return res
        .status(401)
        .json({ error: { message: 'Missing, invalid, or expired access token' } });
    }

    try {
      if (!redisClient.isReady) throw new Error('Redis unavailable');
      const value = await redisClient.get(`userservice:session:${claims.sid}`);
      let session;
      try {
        session = value && JSON.parse(value);
      } catch {
        session = null;
      }

      if (!session || session.userId !== claims.sub) {
        if (optional) return next();
        return res
          .status(401)
          .json({ error: { message: 'Session expired or revoked. Please log in again' } });
      }

      req.auth = { userId: claims.sub, sessionId: claims.sid };
      return next();
    } catch {
      return res
        .status(503)
        .json({ error: { message: 'Authentication is temporarily unavailable' } });
    }
  };
}

module.exports = requireAuth;
