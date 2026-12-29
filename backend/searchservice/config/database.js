const { Pool } = require('pg');
const config = require('./index');
const logger = require('./logger');
if (!config.databaseUrl) throw new Error('Set DATABASE_URL in searchservice/.env');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5000,
  query_timeout: 10000,
});

pool.on('error', () => logger.error('Search database connection error'));
module.exports = { pool };
