// Runs every backend test file against the throwaway databases in ci/compose.yaml.
// Each file gets its own new databases, so files can run side by side without clashing.
//
//   node ci/runBackendTests.js            all tests
//   node ci/runBackendTests.js booking    only files whose path contains "booking"

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
process.chdir(ROOT);

// These packages are installed inside the services, not in the project root.
const { Client } = require(path.join(ROOT, 'backend/paymentservice/node_modules/pg'));
const { Kafka, logLevel } = require(
  path.join(ROOT, 'backend/notificationservice/node_modules/kafkajs'),
);

const { createTopics } = require(path.join(ROOT, 'backend/shared/test/createTopics'));

const POSTGRES_URL = 'postgresql://postgres:test@localhost:55432/';
const KAFKA_BROKER = 'localhost:59092';
const FILES_AT_ONCE = 4;
const FILE_TIMEOUT_MS = 200000;

// Lists the SQL migrations of a service that uses Prisma, oldest first.
function prismaMigrations(service) {
  const folder = `backend/${service}/prisma/migrations`;
  return fs
    .readdirSync(folder)
    .sort()
    .map((name) => `${folder}/${name}/migration.sql`)
    .filter((file) => fs.existsSync(file));
}

// Lists the SQL migrations of a service that uses plain SQL files, oldest first.
function sqlMigrations(service) {
  const folder = `backend/${service}/migrations`;
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => `${folder}/${name}`);
}

// What each test database contains. `history` is the table in which a service with plain SQL
// migrations records the files it has applied.
const DATABASES = {
  users: {
    migrations: [...prismaMigrations('userservice'), ...sqlMigrations('notificationservice')],
    history: { table: 'notification_migrations', service: 'notificationservice' },
  },
  admin: { migrations: [...prismaMigrations('userservice'), ...prismaMigrations('adminservice')] },
  search: {
    migrations: sqlMigrations('searchservice'),
    history: { table: 'search_migrations', service: 'searchservice' },
  },
  inventory: { migrations: prismaMigrations('inventoryservice') },
  booking: { migrations: prismaMigrations('bookingservice') },
  payments: { migrations: prismaMigrations('paymentservice') },
};

// Opens a connection, runs `work` with it, and always closes it again.
async function withConnection(url, work) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Creates one new database with all its tables and returns its address. The tests refuse to run
// on a database whose name does not look like irctc_<label>_test_<random>.
async function createDatabase(label) {
  const { migrations, history } = DATABASES[label];
  const name = `irctc_${label}_test_${randomBytes(6).toString('hex')}`;
  await withConnection(`${POSTGRES_URL}postgres`, (client) =>
    client.query(`CREATE DATABASE "${name}"`),
  );

  await withConnection(POSTGRES_URL + name, async (client) => {
    if (history) {
      await client.query(
        `CREATE TABLE ${history.table}(name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      );
    }

    for (const file of migrations) {
      await client.query(fs.readFileSync(file, 'utf8'));
      if (history && file.includes(history.service)) {
        await client.query(`INSERT INTO ${history.table}(name) VALUES($1)`, [path.basename(file)]);
      }
    }
  });
  return POSTGRES_URL + name;
}

// Decides which databases a test file needs, creates them, and returns them as settings.
async function databaseSettings(file) {
  const service = file.split('/')[1];
  const settings = {};

  if (['userservice', 'apigateway', 'notificationservice'].includes(service)) {
    settings.DATABASE_URL = await createDatabase('users');
  }

  if (service === 'adminservice' || file.endsWith('searchservice/test/integration.test.js')) {
    settings.DATABASE_URL = await createDatabase('admin');
  }

  if (service === 'searchservice') {
    settings.SEARCH_DATABASE_URL = await createDatabase('search');
    settings.ELASTICSEARCH_INDEX_PREFIX = `irctc-search-test-${randomBytes(5).toString('hex')}`;
  }

  if (
    ['inventoryservice', 'bookingservice', 'paymentservice'].includes(service) ||
    file.endsWith('searchservice/test/inventory.test.js')
  ) {
    settings.INVENTORY_DATABASE_URL = await createDatabase('inventory');
  }

  if (['bookingservice', 'paymentservice'].includes(service)) {
    settings.BOOKING_DATABASE_URL = await createDatabase('booking');
  }

  if (service === 'paymentservice') {
    settings.PAYMENT_DATABASE_URL = await createDatabase('payments');
  }

  return settings;
}

// Creates the Kafka topic that the notification tests publish to.
async function createNotificationTopic() {
  const kafka = new Kafka({ brokers: [KAFKA_BROKER], logLevel: logLevel.ERROR });
  const admin = kafka.admin();
  await admin.connect();
  try {
    await createTopics(admin, [
      { topic: 'irctc.notifications.v1', numPartitions: 1, replicationFactor: 1 },
    ]);
  } finally {
    await admin.disconnect();
  }
}

// Finds the test files whose path contains the given text.
function findTestFiles(filter = '') {
  return fs
    .readdirSync('backend')
    .map((service) => `backend/${service}/test`)
    .filter((folder) => fs.existsSync(folder))
    .flatMap((folder) => fs.readdirSync(folder).map((name) => `${folder}/${name}`))
    .filter((file) => file.endsWith('.test.js') && file.includes(filter));
}

// Reads one number, such as "pass" or "fail", from the summary that Node prints.
function readCount(output, name) {
  return Number(output.match(new RegExp(`^# ${name} (\\d+)`, 'm'))?.[1] ?? 0);
}

// Runs one test file in its own process and collects everything it prints.
function runNodeTests(file, settings) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      KAFKA_BROKERS: KAFKA_BROKER,
      REDIS_URL: 'redis://localhost:56379',
      REDIS_HOST: '',
      DATABASE_HOST: '',
      ELASTICSEARCH_URL: 'http://localhost:59200',
      ...settings,
    };
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', file], {
      env,
      timeout: FILE_TIMEOUT_MS,
    });

    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ exitCode, output }));
  });
}

// Prepares and runs one file, then prints a line with the result. A skipped test counts as a
// problem, because a test that silently stops running protects nothing.
async function runFile(file) {
  const startedAt = Date.now();
  const { exitCode, output } = await runNodeTests(file, await databaseSettings(file));
  const passed = readCount(output, 'pass');
  const skipped = readCount(output, 'skipped');
  const ok = exitCode === 0 && passed > 0 && skipped === 0;
  const seconds = Math.round((Date.now() - startedAt) / 1000);

  console.log(`${ok ? 'PASS' : 'FAIL'}  ${file}  (${passed} passed, ${seconds}s)`);
  if (!ok) console.log(output);
  return { ok, passed };
}

// Runs all files, a few at a time, and fails if any of them failed.
async function main() {
  const files = findTestFiles(process.argv[2]);
  if (!files.length) throw new Error('No test files match');
  await createNotificationTopic();

  const waiting = [...files];
  const results = [];

  // Takes the next waiting file until none are left.
  async function worker() {
    while (waiting.length) results.push(await runFile(waiting.shift()));
  }

  await Promise.all(Array.from({ length: FILES_AT_ONCE }, worker));

  const failedFiles = results.filter((result) => !result.ok).length;
  const passedTests = results.reduce((sum, result) => sum + result.passed, 0);
  console.log(
    `\n${passedTests} tests passed in ${files.length} files, ${failedFiles} files failed`,
  );
  if (failedFiles) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Test runner failed:', error);
  process.exitCode = 1;
});
