// Creates and drops only uniquely named disposable databases. No project records are changed.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client, escapeIdentifier } = require('pg');
const root = path.resolve(__dirname, '../../..');
const env = require('dotenv').parse(fs.readFileSync(path.join(root, '.env')));
const suffix = randomBytes(6).toString('hex');
const host = process.env.SEAT_TEST_HOST || 'localhost';

const adminOptions = {
  host,
  port: Number(process.env.SEAT_TEST_PORT || 5432),
  user: env.POSTGRES_USER || 'irctc_user',
  password: env.POSTGRES_PASSWORD,
  database: 'postgres',
  connectionTimeoutMillis: 5000,
};
const names = {
  bookingservice: `irctc_booking_test_${suffix}`,
  inventoryservice: `irctc_inventory_test_${suffix}`,
};

const created = [];

// Creates temporary databases, runs the seat selection tests on them, then removes them.
async function run() {
  const admin = new Client(adminOptions);
  await admin.connect();
  try {
    for (const [service, database] of Object.entries(names)) {
      if (!/^irctc_(booking|inventory)_test_[a-f0-9]+$/.test(database)) {
        throw new Error('Invalid test database name');
      }

      await admin.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
      created.push(database);
      const client = new Client({ ...adminOptions, database });
      await client.connect();
      try {
        const migrations = path.join(root, 'backend', service, 'prisma/migrations');
        for (const name of fs.readdirSync(migrations).sort()) {
          const sql = path.join(migrations, name, 'migration.sql');
          if (fs.existsSync(sql)) await client.query(fs.readFileSync(sql, 'utf8'));
        }
      } finally {
        await client.end();
      }
    }

    // Builds the connection address of one temporary database.
    function url(database) {
      const value = new URL(`postgresql://${host}:${adminOptions.port}/${database}`);
      value.username = adminOptions.user;
      value.password = adminOptions.password;
      return value.toString();
    }

    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--test', 'test/seat-selection.test.js'], {
        cwd: path.join(root, 'backend/bookingservice'),
        stdio: 'inherit',
        env: {
          ...process.env,
          BOOKING_DATABASE_URL: url(names.bookingservice),
          INVENTORY_DATABASE_URL: url(names.inventoryservice),
          DATABASE_HOST: host,
          DATABASE_INTERNAL_PORT: String(adminOptions.port),
        },
      });

      child.once('error', reject);
      child.once('exit', resolve);
    });

    process.exitCode = code || 0;
  } finally {
    for (const database of created) {
      await admin.query(`DROP DATABASE ${escapeIdentifier(database)} WITH (FORCE)`);
    }

    await admin.end();
    console.log('Disposable seat-selection databases removed.');
  }
}

run().catch(() => {
  console.error(
    'Seat-selection test setup failed; check local PostgreSQL access and the test output.',
  );
  process.exitCode = 1;
});
