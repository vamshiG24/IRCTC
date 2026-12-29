// Forwards booking requests for signed-in users. Only admins may manage fares.
module.exports =
  ({ authenticate, authorizeAdmin, bookingProxy }) =>
  (req, res, next) => {
    if (['GET', 'POST'].includes(req.method) && req.path === '/api/v1/bookings/fares') {
      return authorizeAdmin(req, res, () => bookingProxy.middleware(req, res));
    }

    if (
      (req.method === 'POST' &&
        /^\/api\/v1\/bookings(\/[a-f0-9-]{36}\/cancel)?\/?$/i.test(req.path)) ||
      (req.method === 'GET' &&
        /^\/api\/v1\/bookings(\/[a-f0-9-]{36}(\/ticket)?)?\/?$/i.test(req.path))
    ) {
      return authenticate(req, res, () => bookingProxy.middleware(req, res));
    }

    return next();
  };
