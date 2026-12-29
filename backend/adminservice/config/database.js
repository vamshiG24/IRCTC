const { Pool } = require('pg');
const config = require('./index');
const logger = require('./logger');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});

pool.on('error', () => logger.error('Admin outbox database connection error'));
module.exports = { pool };
