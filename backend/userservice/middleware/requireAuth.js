const { verifyToken, assertActiveSession } = require('../utils/tokens');

async function requireAuth(req, res, next) {
  try {
    const claims = verifyToken(req.cookies?.accessToken, 'access');
    await assertActiveSession(claims);
    req.auth = { userId: claims.sub, sessionId: claims.sid };
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = requireAuth;
