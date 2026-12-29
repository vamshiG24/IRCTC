// Sends errors as JSON. Unexpected errors are logged but shown only as a general message.
module.exports = (logger) => (error, req, res, next) => {
  if (res.headersSent) return next(error);

  const status =
    error.type === 'entity.too.large'
      ? 413
      : [400, 415].includes(error.status)
        ? error.status
        : 503;
  const messages = {
    400: 'Invalid request body',
    413: 'Request body exceeds the 64 KB limit',
    415: 'Unsupported content encoding',
    503: 'Gateway is temporarily unavailable',
  };

  logger.error('Gateway request failed', { requestId: req.requestId, statusCode: status });
  res.status(status).json({ error: { message: messages[status] } });
};
