// Forwards payment requests. The Razorpay webhook has no login, because the payment service checks
// its signature instead.
module.exports =
  ({ authenticate, authorizeAdmin, paymentProxy }) =>
  (req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/v1/payments/webhooks/razorpay') {
      return paymentProxy.middleware(req, res);
    }

    if (req.method === 'POST' && req.path === '/api/v1/payments/admin/reconcile') {
      return authorizeAdmin(req, res, () => paymentProxy.middleware(req, res));
    }

    if (
      (req.method === 'GET' &&
        /^\/api\/v1\/payments\/bookings\/[a-f0-9-]{36}\/?$/i.test(req.path)) ||
      (req.method === 'POST' &&
        /^\/api\/v1\/payments\/bookings\/[a-f0-9-]{36}\/(mock|verify)\/?$/i.test(req.path))
    ) {
      return authenticate(req, res, () => paymentProxy.middleware(req, res));
    }

    return next();
  };
