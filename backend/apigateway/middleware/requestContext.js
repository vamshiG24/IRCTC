const { randomUUID } = require('node:crypto');

// Gives every request an ID that is passed to all services, so one request can be followed through
// every log.
module.exports = (logger) => (req, res, next) => {
  req.requestId = randomUUID();
  res.set('X-Request-ID', req.requestId);
  res.set('Cache-Control', 'no-store');
  const started = process.hrtime.bigint();
  res.on('finish', () =>
    logger.info('Request completed', {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2)),
    }),
  );
  next();
};
