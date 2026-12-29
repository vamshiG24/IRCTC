const { Pool } = require('pg');
const config = require('./index');
const logger = require('./logger');

if (!config.databaseUrl) throw new Error('Set DATABASE_URL in notificationservice/.env');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
  statement_timeout: 5000,
});

pool.on('error', () => logger.error('Notification database connection error'));

// Fails early if the database is down or its tables are missing.
async function checkDatabase() {
  await pool.query('SELECT event_id FROM processed_events LIMIT 0');
}

module.exports = { pool, checkDatabase };
