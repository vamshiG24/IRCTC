const config = require('./index');

const allowedOrigins = new Set([config.frontendOrigin, config.apiOrigin, config.gatewayOrigin]);

const corsOptions = {
  credentials: true,
  origin(origin, callback) {
    callback(null, !origin || allowedOrigins.has(origin));
  },
};

module.exports = { allowedOrigins, corsOptions };
