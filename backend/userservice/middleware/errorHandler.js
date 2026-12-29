const logger = require('../config/logger');

// Logs an error and sends a safe JSON answer.
function errorHandler(err, req, res, next) {
  const invalidJson = err.type === 'entity.parse.failed';
  logger.error(
    invalidJson ? 'Invalid JSON body' : err.message || 'Request failed',
    invalidJson ? {} : { stack: err.stack },
  );

  if (res.headersSent) {
    return next(err);
  }

  const requestedStatus = err.statusCode || err.status;

  const statusCode =
    Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus <= 599
      ? requestedStatus
      : 500;

  let message = statusCode >= 500 ? 'Internal server error' : err.message || 'Request failed';

  if (invalidJson) {
    message = 'Invalid JSON body';
  }

  return res.status(statusCode).json({ error: { message } });
}

module.exports = errorHandler;
