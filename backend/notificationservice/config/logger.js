const winston = require('winston');
const config = require('./index');

module.exports = winston.createLogger({
  level: config.logLevel,
  defaultMeta: { service: 'notificationservice' },
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});
