const PUBLIC_ROUTES = new Set([
  'POST /api/v1/auth/signup/otp',
  'POST /api/v1/auth/signup',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/admin/signup/otp',
  'POST /api/v1/auth/admin/signup',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  'POST /api/v1/auth/password/reset/otp',
  'POST /api/v1/auth/password/reset',
  'GET /api/v1/auth/google/challenge',
  'POST /api/v1/auth/google',
]);
const PROTECTED_ROUTES = new Set([
  'GET /api/v1/auth/me',
  'PATCH /api/v1/users/me',
  'DELETE /api/v1/users/me',
  'POST /api/v1/users/me/password',
  'GET /api/v1/users/me/sessions',
  'POST /api/v1/users/me/logout-all',
]);

const PROTECTED_SESSION_DELETE = /^\/api\/v1\/users\/me\/sessions\/[a-f0-9-]{36}$/i;
const ADMIN_USER_BY_ID = /^\/api\/v1\/users\/[a-f0-9-]{36}$/i;

const DEV_PAGES = new Set([
  '/auth/google-test',
  '/auth/google-test/',
  '/auth/google-test/assets/google-auth.html',
  '/auth/google-test/assets/google-auth.js',
  '/auth/google-test/assets/google-auth.css',
]);

// Forwards account requests. Each path is listed as public, signed-in or admin, so a new user
// service route stays private until it is added here.
module.exports =
  ({ config, authenticate, authorizeAdmin, optionalAuthenticate, authLimiter, proxy }) =>
  (req, res, next) => {
    const route = `${req.method} ${req.path}`;
    if (
      PROTECTED_ROUTES.has(route) ||
      (req.method === 'DELETE' && PROTECTED_SESSION_DELETE.test(req.path))
    ) {
      return authenticate(req, res, () => proxy.middleware(req, res));
    }

    if (
      (req.method === 'GET' && req.path === '/api/v1/users') ||
      (['GET', 'DELETE'].includes(req.method) && ADMIN_USER_BY_ID.test(req.path))
    ) {
      return authorizeAdmin(req, res, () => proxy.middleware(req, res));
    }

    if (PUBLIC_ROUTES.has(route)) {
      if (req.path === '/api/v1/auth/logout') {
        return optionalAuthenticate(req, res, () => proxy.middleware(req, res));
      }

      if (['/api/v1/auth/refresh', '/api/v1/auth/logout'].includes(req.path)) {
        return proxy.middleware(req, res);
      }

      return authLimiter(req, res, () => proxy.middleware(req, res));
    }

    if (
      config.nodeEnv !== 'production' &&
      ['GET', 'HEAD'].includes(req.method) &&
      DEV_PAGES.has(req.path)
    ) {
      return proxy.middleware(req, res);
    }

    return next();
  };
