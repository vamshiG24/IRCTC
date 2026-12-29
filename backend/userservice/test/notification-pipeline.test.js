const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { before, after, describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');

const suffix = randomUUID();
process.env.KAFKA_NOTIFICATION_TOPIC = `irctc-test-notifications-${suffix}`;
process.env.NOTIFICATION_ENCRYPTION_KEY = 'c'.repeat(64);
process.env.OTP_SECRET = 'test-only-kafka-pipeline-otp-secret-over-32-characters';

const config = require('../config');
const logger = require('../config/logger');
const prisma = require('../config/prisma');
const { redisClient, connectRedis } = require('../config/redis');
const { kafka, producer, disconnectKafka } = require('../config/kafka');
const notifications = require('../events/notificationProducer');
const { publishPendingWelcomeEvents } = require('../events/welcomeOutbox');
const { sendSignupOtp, signup } = require('../controllers/auth.controller');
const errorHandler = require('../middleware/errorHandler');
const { createEmailHandler } = require('../../notificationservice/services/email');
const { pool: notificationPool } = require('../../notificationservice/config/database');
const { createProcessedEventStore } = require('../../notificationservice/services/processedEvents');
const { createNotificationConsumer } = require('../../notificationservice/consumers/notifications');
const { WELCOME_EMAIL, notificationEvent } = require('../../shared/notifications');
const { createTopics } = require('../../shared/test/createTopics');

describe('real Kafka signup notification pipeline with mocked SMTP', { timeout: 60000 }, () => {
  const dlqTopic = `irctc-test-dlq-${suffix}`;
  const groupId = `irctc-test-notification-worker-${suffix}`;
  const dlqGroup = `irctc-test-dlq-reader-${suffix}`;
  const admin = kafka.admin();
  const reader = kafka.consumer({ groupId: dlqGroup, allowAutoTopicCreation: false });
  const emails = [];
  const events = new Set();
  const messages = [];
  const failures = [];
  let worker;
  let server;
  let baseUrl;
  let failing = false;
  let databaseOffline = false;
  let blockedClaims = 0;

  before(async () => {
    logger.silent = true;
    await connectRedis();
    await admin.connect();
    await createTopics(
      admin,
      [config.notificationTopic, dlqTopic].map((topic) => ({
        topic,
        numPartitions: 1,
        replicationFactor: 1,
        configEntries: [{ name: 'retention.ms', value: '3600000' }],
      })),
    );
    const app = express();
    app.use(express.json());
    app.post('/signup/otp', sendSignupOtp);
    app.post('/signup', signup);
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    baseUrl = `http://localhost:${server.address().port}`;
    const store = createProcessedEventStore(notificationPool);

    const handleEmail = createEmailHandler({
      eventStore: {
        ...store,
        claim: async (event) => {
          if (databaseOffline) {
            blockedClaims += 1;
            throw new Error('Simulated database outage');
          }

          return store.claim(event);
        },
      },
      config: { ...config, gmailUser: 'test@gmail.com', emailFromName: 'IRCTC Demo' },
      logger,
      wait: async () => {},
      mailer: {
        sendMail: async (message) => {
          if (failing) throw new Error('Private SMTP response with secrets');
          messages.push(message);
          return { accepted: [message.to] };
        },
      },
    });

    worker = createNotificationConsumer({
      kafka,
      config: {
        notificationTopic: config.notificationTopic,
        dlqTopic,
        kafkaGroupId: groupId,
      },
      logger,
      handleEmail: async (event, heartbeat) => {
        if (event?.id) events.add(event.id);
        return handleEmail(event, heartbeat);
      },
    });
    await reader.connect();
    await reader.subscribe({ topic: dlqTopic, fromBeginning: true });
    await reader.run({
      eachMessage: async ({ message }) => {
        failures.push(JSON.parse(message.value.toString()));
      },
    });
  });

  after(async () => {
    if (worker) await worker.stop();
    await reader.stop();
    await reader.disconnect();
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectKafka();
    await prisma.user.deleteMany({ where: { email: { in: emails } } });

    const keys = emails.flatMap((email) => {
      const hash = createHash('sha256').update(email).digest('hex');
      return [`userservice:signup-otp:{${hash}}:code`, `userservice:signup-otp:{${hash}}:cooldown`];
    });

    if (events.size) {
      await notificationPool.query(
        'DELETE FROM processed_events WHERE event_id = ANY($1::uuid[])',
        [[...events]],
      );
    }

    await notificationPool.end();
    if (keys.length) await redisClient.del(keys);
    await admin.deleteGroups([groupId, dlqGroup]);
    await admin.deleteTopics({ topics: [config.notificationTopic, dlqTopic] });
    await admin.disconnect();
    await prisma.$disconnect();
    if (redisClient.isOpen) redisClient.destroy();
  });

  async function until(predicate, description) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await delay(50);
    }

    assert.fail(`Timed out waiting for ${description}`);
  }

  async function post(path, body) {
    const response = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });

    return { status: response.status, body: await response.json() };
  }

  it('queues an OTP while the worker is offline, then delivers it and sends a welcome after signup', async () => {
    const email = `pipeline-test-${suffix}@example.com`;
    emails.push(email);
    const queued = await post('/signup/otp', { email });
    assert.equal(queued.status, 202);
    assert.equal(queued.body.message, 'Verification email queued');
    assert.equal(messages.length, 0);
    await worker.start();
    await until(() => messages.length === 1, 'OTP consumer delivery');
    const otp = messages[0].text.match(/\b\d{6}\b/)[0];

    const registered = await post('/signup', {
      email,
      firstName: 'Kafka',
      lastName: 'Tester',
      password: 'A long Kafka test password!',
      otp,
    });

    assert.equal(registered.status, 201);

    const row = await prisma.notificationOutbox.findFirstOrThrow({
      where: { userId: registered.body.user.id },
    });

    events.add(row.id);
    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    await until(() => messages.length === 2, 'welcome consumer delivery');
    assert.match(messages[1].subject, /Welcome/);
    assert.equal(messages[1].to, email);
    assert.ok((await prisma.notificationOutbox.findUnique({ where: { id: row.id } })).publishedAt);
    // A replay of the same broker event does not normally send a second email.
    await notifications.publishNotification(row.payload);
    const offsets = await admin.fetchTopicOffsets(config.notificationTopic);
    await until(async () => {
      const [{ partitions }] = await admin.fetchOffsets({
        groupId,
        topics: [config.notificationTopic],
      });

      return partitions[0].offset === offsets[0].offset;
    }, 'duplicate event acknowledgement');
    assert.equal(messages.length, 2);

    const {
      rows: [processed],
    } = await notificationPool.query('SELECT status FROM processed_events WHERE event_id = $1', [
      row.id,
    ]);

    assert.equal(processed.status, 'sent');
  });

  it('leaves a database-blocked event pending and resumes delivery after recovery', async () => {
    const event = notificationEvent(WELCOME_EMAIL, {
      email: 'database-recovery-test@example.com',
      firstName: 'Recovery',
      userId: randomUUID(),
    });

    events.add(event.id);
    const count = messages.length;
    databaseOffline = true;
    try {
      await notifications.publishNotification(event);
      await until(() => blockedClaims > 0, 'database outage observed');
      assert.equal(messages.length, count);
      assert.equal(
        failures.some((failure) => failure.eventId === event.id),
        false,
      );
    } finally {
      databaseOffline = false;
    }

    await until(() => messages.length === count + 1, 'delivery after database recovery');
    await until(async () => {
      const {
        rows: [row],
      } = await notificationPool.query('SELECT status FROM processed_events WHERE event_id = $1', [
        event.id,
      ]);

      return row?.status === 'sent';
    }, 'durable sent status after recovery');
  });

  it('dead-letters failed delivery without copying the recipient or SMTP details', async () => {
    failing = true;

    const event = notificationEvent(WELCOME_EMAIL, {
      email: 'private-pipeline-test@example.com',
      firstName: 'Failure',
      userId: randomUUID(),
    });

    events.add(event.id);
    await notifications.publishNotification(event);
    await until(
      () => failures.some((failure) => failure.eventId === event.id),
      'delivery dead letter',
    );
    const record = failures.find((failure) => failure.eventId === event.id);
    assert.equal(record.reason, 'EMAIL_DELIVERY_FAILED');
    assert.equal(record.source.topic, config.notificationTopic);
    assert.equal(JSON.stringify(record).includes(event.data.email), false);
    assert.equal(JSON.stringify(record).includes('Private SMTP'), false);
    failing = false;
  });

  it('dead-letters malformed messages and continues processing the partition', async () => {
    await producer.send({
      topic: config.notificationTopic,
      acks: -1,
      messages: [{ value: 'not-json secret OTP 123456' }],
    });
    await until(
      () => failures.some((failure) => failure.reason === 'INVALID_JSON'),
      'malformed event dead letter',
    );
    const record = failures.find((failure) => failure.reason === 'INVALID_JSON');
    assert.equal(JSON.stringify(record).includes('123456'), false);

    const event = notificationEvent(WELCOME_EMAIL, {
      email: 'recovered-pipeline-test@example.com',
      firstName: 'Recovered',
      userId: randomUUID(),
    });

    events.add(event.id);
    await notifications.publishNotification(event);
    await until(
      () => messages.some((message) => message.to === event.data.email),
      'partition recovery',
    );
  });
});
