const { allowedOrigins } = require('../config/cors');

// Blocks changes requested by other websites (CSRF protection).
function trustedOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('Origin');
  if (
    (origin && !allowedOrigins.has(origin)) ||
    (!origin && req.get('Sec-Fetch-Site') === 'cross-site')
  ) {
    return next(Object.assign(new Error('Request origin is not allowed'), { statusCode: 403 }));
  }

  return next();
}

module.exports = trustedOrigin;
