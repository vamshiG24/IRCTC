// Only randomly named disposable databases are created or deleted by this runner.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const dotenv = require('dotenv');
const pg = require('pg');
process.chdir(path.resolve(__dirname, '../../..'));

// Creates temporary databases, runs the payment workflow tests on them, then removes them.
async function main() {
  const root = dotenv.parse(fs.readFileSync('.env'));
  const users = dotenv.parse(fs.readFileSync('backend/userservice/.env'));

  const base = new URL(
    'postgresql://' +
      (process.env.TEST_DATABASE_HOST || 'localhost') +
      ':' +
      (process.env.TEST_DATABASE_PORT || root.POSTGRES_PORT || 5432) +
      '/postgres',
  );

  base.username = root.POSTGRES_USER || 'irctc_user';
  base.password = root.POSTGRES_PASSWORD;
  const admin = new pg.Client({ connectionString: base.href, connectionTimeoutMillis: 5000 });
  await admin.connect();
  let failed = false;
  const files = process.argv.slice(2);
  if (!files.length) {
    files.push(
      'backend/paymentservice/test/callback.test.js',
      'backend/paymentservice/test/workflow.test.js',
      'backend/bookingservice/test/saga.test.js',
      'backend/apigateway/test/gateway.test.js',
      'backend/notificationservice/test/email.test.js',
    );
  }

  try {
    for (const file of files) {
      const suffix = randomBytes(6).toString('hex');
      const databases = [];

      const env = {
        ...process.env,
        KAFKA_BROKERS: process.env.TEST_KAFKA_BROKERS || 'localhost:' + (root.KAFKA_PORT || 9092),
        REDIS_URL: users.REDIS_URL,
      };

      try {
        const services = file.includes('notificationservice')
          ? [['notificationservice', 'notifications']]
          : file.includes('gateway')
            ? []
            : [
                ['inventoryservice', 'inventory'],
                ['bookingservice', 'booking'],
                ['paymentservice', 'payments'],
              ];

        for (const [service, label] of services) {
          const name = 'irctc_' + label + '_test_' + suffix;
          await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(name));
          databases.push(name);
          const url = new URL(base);
          url.pathname = '/' + name;
          env[
            label === 'payments'
              ? 'PAYMENT_DATABASE_URL'
              : label === 'notifications'
                ? 'DATABASE_URL'
                : label.toUpperCase() + '_DATABASE_URL'
          ] = url.href;
          const client = new pg.Client({ connectionString: url.href });
          await client.connect();
          try {
            if (label === 'notifications') {
              await client.query(
                'CREATE TABLE notification_migrations(name TEXT PRIMARY KEY,applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
              );
              for (const entry of fs.readdirSync('backend/notificationservice/migrations').sort()) {
                if (entry.endsWith('.sql')) {
                  await client.query(
                    fs.readFileSync('backend/notificationservice/migrations/' + entry, 'utf8'),
                  );
                  await client.query('INSERT INTO notification_migrations(name) VALUES($1)', [
                    entry,
                  ]);
                }
              }
            } else {
              const dir = 'backend/' + service + '/prisma/migrations';
              for (const entry of fs.readdirSync(dir).sort()) {
                const sql = dir + '/' + entry + '/migration.sql';
                if (fs.existsSync(sql)) await client.query(fs.readFileSync(sql, 'utf8'));
              }
            }
          } finally {
            await client.end();
          }
        }

        console.log('Running ' + file);

        const status = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['--test', file], {
            env,
            stdio: 'inherit',
            timeout: 180000,
          });

          child.once('error', reject);
          child.once('exit', resolve);
        });

        if (status !== 0) {
          failed = true;
          break;
        }
      } finally {
        for (const name of databases) {
          if (!/^irctc_(booking|inventory|payments|notifications)_test_[a-f0-9]+$/.test(name)) {
            throw new Error('Unsafe database name');
          }

          await admin.query('DROP DATABASE ' + pg.escapeIdentifier(name) + ' WITH (FORCE)');
        }
      }
    }
  } finally {
    await admin.end();
  }

  console.log('Removed this run’s disposable databases.');
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Workflow runner failed:', error.code || error.message);
  process.exitCode = 1;
});
