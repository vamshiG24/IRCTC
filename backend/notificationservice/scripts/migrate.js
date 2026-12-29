const { Client, escapeIdentifier, escapeLiteral } = require('pg');
const { readdir, readFile } = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');

// Creates this service's own database and login. It runs with the database admin account, which
// only the migration job has.
async function bootstrap() {
  if (
    !config.databaseUrl ||
    !process.env.DATABASE_ADMIN_USER ||
    !process.env.DATABASE_ADMIN_PASSWORD
  ) {
    throw new Error('Configure DATABASE_URL and database bootstrap admin credentials');
  }

  const url = new URL(config.databaseUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (
    !database ||
    !user ||
    !password ||
    ['postgres', 'template0', 'template1'].includes(database) ||
    user === process.env.DATABASE_ADMIN_USER
  ) {
    throw new Error('Use a dedicated notification database and role');
  }

  const admin = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: 'postgres',
    user: process.env.DATABASE_ADMIN_USER,
    password: process.env.DATABASE_ADMIN_PASSWORD,
    connectionTimeoutMillis: 5000,
  });

  await admin.connect();
  try {
    await admin.query("SELECT pg_advisory_lock(hashtext('irctc:notification-bootstrap'))");
    if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user])).rowCount) {
      await admin.query(
        `CREATE ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(password)}`,
      );
    }

    const existing = await admin.query(
      'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1',
      [database],
    );

    if (!existing.rowCount) {
      await admin.query(
        `CREATE DATABASE ${escapeIdentifier(database)} OWNER ${escapeIdentifier(user)}`,
      );
    } else if (existing.rows[0].owner !== user) {
      throw new Error('Notification database has a different owner');
    }
  } finally {
    await admin.end();
  }
}

// Runs each SQL file once, in name order. The lock stops two copies from migrating at the same
// time.
async function migrate(client) {
  await client.query("SELECT pg_advisory_lock(hashtext('notificationservice:migrations'))");
  try {
    await client.query(
      'CREATE TABLE IF NOT EXISTS notification_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    );
    const directory = path.join(__dirname, '..', 'migrations');
    for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
      if (
        (await client.query('SELECT 1 FROM notification_migrations WHERE name = $1', [name]))
          .rowCount
      ) {
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(await readFile(path.join(directory, name), 'utf8'));
        await client.query('INSERT INTO notification_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('notificationservice:migrations'))");
  }
}

// Copies the "already sent" markers from Redis, used by an older version, so old emails are not
// sent twice.
async function importLegacyMarkers(
  client,
  redisClient,
  { name = 'legacy_redis_processed_markers_v1' } = {},
) {
  await client.query("SELECT pg_advisory_lock(hashtext('notificationservice:redis-import'))");
  try {
    if (
      (await client.query('SELECT 1 FROM notification_migrations WHERE name = $1', [name])).rowCount
    ) {
      return 0;
    }

    let imported = 0;
    for await (const keys of redisClient.scanIterator({
      MATCH: 'notificationservice:processed:*',
      COUNT: 100,
    })) {
      for (const key of keys) {
        const eventId = key.slice('notificationservice:processed:'.length);
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(eventId)) {
          continue;
        }

        const status = await redisClient.get(key);
        if (!['sent', 'expired'].includes(status)) continue;

        const result = await client.query(
          `INSERT INTO processed_events (event_id, status, processed_at)
          VALUES ($1, $2, NOW()) ON CONFLICT (event_id) DO NOTHING`,
          [eventId, status],
        );

        imported += result.rowCount;
      }
    }

    await client.query('INSERT INTO notification_migrations (name) VALUES ($1)', [name]);
    return imported;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('notificationservice:redis-import'))");
  }
}

// Runs the steps chosen on the command line.
async function main() {
  if (!config.databaseUrl) throw new Error('Set DATABASE_URL in notificationservice/.env');
  if (process.argv.includes('--bootstrap')) await bootstrap();

  const client = new Client({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
  });

  await client.connect();
  try {
    await migrate(client);
    if (
      process.argv.includes('--import-redis') &&
      !(
        await client.query(
          "SELECT 1 FROM notification_migrations WHERE name = 'legacy_redis_processed_markers_v1'",
        )
      ).rowCount
    ) {
      const { redisClient, connectRedis } = require('../config/redis');
      try {
        await connectRedis();
        console.log(
          `Imported ${await importLegacyMarkers(client, redisClient)} legacy notification markers`,
        );
      } finally {
        if (redisClient.isOpen) redisClient.destroy();
      }
    }

    console.log('Notification database migrations complete');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error(
      'Notification database setup failed; check database ownership, credentials, and dependencies',
    );
    process.exitCode = 1;
  });
}

module.exports = { migrate, importLegacyMarkers };
