const PUBLIC_ROUTES = new Set([
  'POST /api/v1/auth/signup/otp', 'POST /api/v1/auth/signup', 'POST /api/v1/auth/login',
  'POST /api/v1/auth/admin/signup/otp', 'POST /api/v1/auth/admin/signup',
  'POST /api/v1/auth/refresh', 'POST /api/v1/auth/logout',
  'GET /api/v1/auth/google/challenge', 'POST /api/v1/auth/google',
]);
const PROTECTED_ROUTES = new Set(['GET /api/v1/auth/me']);
const DEV_PAGES = new Set([
  '/auth/google-test', '/auth/google-test/',
  '/auth/google-test/assets/google-auth.html', '/auth/google-test/assets/google-auth.js', '/auth/google-test/assets/google-auth.css',
]);

module.exports = ({ config, authenticate, optionalAuthenticate, authLimiter, proxy }) => (req, res, next) => {
  const route = `${req.method} ${req.path}`;
  if (PROTECTED_ROUTES.has(route)) return authenticate(req, res, () => proxy.middleware(req, res));
  if (PUBLIC_ROUTES.has(route)) {
    if (req.path === '/api/v1/auth/logout') return optionalAuthenticate(req, res, () => proxy.middleware(req, res));
    if (['/api/v1/auth/refresh', '/api/v1/auth/logout'].includes(req.path)) return proxy.middleware(req, res);
    return authLimiter(req, res, () => proxy.middleware(req, res));
  }
  if (config.nodeEnv !== 'production' && ['GET', 'HEAD'].includes(req.method) && DEV_PAGES.has(req.path)) {
    return proxy.middleware(req, res);
  }
  return next();
};
