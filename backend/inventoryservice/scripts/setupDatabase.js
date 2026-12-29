const { Client, escapeIdentifier, escapeLiteral } = require('pg');
const { spawn } = require('node:child_process');
const config = require('../config');

// Creates this service's own database and login. It runs with the database admin account, which
// only the migration job has; the running service never sees it.
async function bootstrapDatabase() {
  if (
    !config.databaseUrl ||
    !process.env.DATABASE_ADMIN_USER ||
    !process.env.DATABASE_ADMIN_PASSWORD
  ) {
    throw new Error('Configure the inventory database URL and migration-job bootstrap credentials');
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
    throw new Error('Use a dedicated inventory-service database and role');
  }

  const client = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: 'postgres',
    user: process.env.DATABASE_ADMIN_USER,
    password: process.env.DATABASE_ADMIN_PASSWORD,
    connectionTimeoutMillis: 5000,
  });

  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('irctc:inventory-database-bootstrap'))");
    if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user])).rowCount) {
      await client.query(
        `CREATE ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(password)}`,
      );
    }

    const existing = await client.query(
      'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1',
      [database],
    );

    if (!existing.rowCount) {
      await client.query(
        `CREATE DATABASE ${escapeIdentifier(database)} OWNER ${escapeIdentifier(user)}`,
      );
    } else if (existing.rows[0].owner !== user) {
      throw new Error('Inventory-service database has a different owner');
    }
  } finally {
    await client.end();
  }
}

// Runs the Prisma migrations in a separate process and fails if they fail.
async function deployMigrations() {
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      {
        cwd: require('node:path').join(__dirname, '..'),
        stdio: 'inherit',
        env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      },
    );

    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('Inventory database migration failed')),
    );
  });
}

// Creates the database first when asked to, then updates its tables.
async function main() {
  if (process.argv.includes('--bootstrap')) await bootstrapDatabase();
  await deployMigrations();
}

if (require.main === module) {
  main().catch(() => {
    console.error(
      'Inventory database setup failed; check database credentials, ownership, and migration logs',
    );
    process.exitCode = 1;
  });
}

module.exports = { bootstrapDatabase, deployMigrations };
