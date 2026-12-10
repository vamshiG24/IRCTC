module.exports = (config) => (req, res, next) => {
  for (const header of ['x-user-id', 'x-user-role', 'x-user-email', 'x-session-id', 'x-authenticated-user', 'x-gateway-key', 'x-request-id']) {
    delete req.headers[header];
  }
  if (!config.trustProxy) {
    for (const header of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']) delete req.headers[header];
  }
  next();
};
