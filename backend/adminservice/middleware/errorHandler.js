const { ZodError } = require('zod');

const publicationErrors = [
  'Unknown station timezone',
  'A published route needs at least two consecutive stops starting at one',
  'Route distance must start at zero and never decrease',
  'A published coach layout needs bookable seats',
  'A published composition needs consecutive coach positions starting at one',
  'Publish coach layouts before publishing a composition',
  'A schedule needs an active train and published route and composition',
  'Published schedules for one train cannot overlap on operating days',
  'A schedule needs timing for every route stop',
  'Origin needs departure offset zero and no arrival',
  'Stop timings must be chronological with valid endpoint times',
];

// Turns known database and validation errors into clear HTTP answers. Anything else becomes a
// general "temporarily unavailable" (503), so internal details never reach the client.
module.exports = (logger) => (error, req, res, next) => {
  if (res.headersSent) return next(error);
  let status = error.statusCode || 503;
  let message = status < 500 ? error.message : 'Admin service is temporarily unavailable';
  if (error instanceof ZodError) {
    status = 400;
    message = 'Invalid request';
    return res.status(status).json({
      error: {
        message,
        details: error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
  }

  if (error.type === 'entity.parse.failed') {
    status = 400;
    message = 'Invalid JSON body';
  }

  if (error.type === 'entity.too.large') {
    status = 413;
    message = 'Request body is too large';
  }

  if (error.code === 'P2002') {
    status = 409;
    message = 'A resource with this identifier or version already exists';
  }

  if (error.code === 'P2003') {
    status = 409;
    message = 'Referenced configuration is missing, mismatched, or still in use';
  }

  if (error.code === 'P2025') {
    status = 404;
    message = 'Resource not found';
  }

  const sqlCode = String(
    error.meta?.code || error.meta?.driverAdapterError?.cause?.originalCode || '',
  );

  if (
    error.code === 'P2034' ||
    ['40001', '40P01'].includes(sqlCode) ||
    /could not serialize access|serialization failure|deadlock detected/i.test(error.message || '')
  ) {
    status = 409;
    message = 'Concurrent change detected; fetch the latest resource before retrying';
  }

  const reason = publicationErrors.find((text) => error.message?.includes(text));
  if (reason) {
    status = 422;
    message = reason;
  } else if (
    /immutable|Create a new version|configuration cannot be deleted/.test(error.message || '')
  ) {
    status = 409;
    message = 'Published configuration is immutable; create a new version';
  } else if (
    error.code === 'P2004' ||
    /check constraint|CheckConstraintViolation/.test(error.message || '')
  ) {
    status = 422;
    message = 'Configuration violates database constraints';
  }

  if (status >= 500) {
    logger.error('Admin request failed', {
      requestId: req.requestId,
      code: error.code || 'INTERNAL',
    });
  }

  return res.status(status).json({ error: { message } });
};
