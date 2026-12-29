// Blocks changes requested by other websites. Cookies are sent automatically, so this stops
// another site from acting for a signed-in user (CSRF).
module.exports = (allowedOrigins) => (req, res, next) => {
  const origin = req.get('Origin');
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (
    (origin && !allowedOrigins.has(origin)) ||
    (unsafe && !origin && req.get('Sec-Fetch-Site') === 'cross-site')
  ) {
    return res.status(403).json({ error: { message: 'Request origin is not allowed' } });
  }

  next();
};
