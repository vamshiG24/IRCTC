const winston = require('winston');
const config = require('./index');

const logger = winston.createLogger({
  level: config.logLevel,
  defaultMeta: { service: 'userservice' },
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  transports: [new winston.transports.Console()],
});

module.exports = logger;
