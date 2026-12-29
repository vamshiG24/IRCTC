const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, beforeEach, describe, it } = require('node:test');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const notifications = require('../events/notificationProducer');
const { withWelcomeEvent, publishPendingWelcomeEvents } = require('../events/welcomeOutbox');

describe('transactional welcome outbox', () => {
  const originalPublish = notifications.publishNotification;
  const users = [];
  let published;
  before(() => {
    logger.silent = true;
  });
  beforeEach(() => {
    published = [];
    notifications.publishNotification = async (event) => {
      published.push(event);
    };
  });
  after(async () => {
    notifications.publishNotification = originalPublish;
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  async function account() {
    const user = await prisma.user.create({
      data: withWelcomeEvent({
        email: `outbox-test-${randomUUID()}@example.com`,
        firstName: 'Welcome',
        lastName: 'Tester',
        isEmailVerified: true,
      }),
    });

    users.push(user.id);
    const row = await prisma.notificationOutbox.findFirstOrThrow({ where: { userId: user.id } });
    return { user, row };
  }

  it('publishes a committed event and marks it only after broker acknowledgement', async () => {
    const { user, row } = await account();
    notifications.publishNotification = async (event) => {
      assert.equal(
        (await prisma.notificationOutbox.findUnique({ where: { id: event.id } })).publishedAt,
        null,
      );
      published.push(event);
    };

    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    assert.equal(published.length, 1);
    assert.equal(published[0].data.userId, user.id);
    assert.ok((await prisma.notificationOutbox.findUnique({ where: { id: row.id } })).publishedAt);
    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    assert.equal(published.length, 1);
  });

  it('retains a failed event with backoff and retries the same event ID', async () => {
    const { row } = await account();
    notifications.publishNotification = async () => {
      throw new Error('Broker offline');
    };

    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    const failed = await prisma.notificationOutbox.findUnique({ where: { id: row.id } });
    assert.equal(failed.publishedAt, null);
    assert.equal(failed.attempts, 1);
    assert.ok(failed.nextAttemptAt > new Date());
    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    assert.equal(
      (await prisma.notificationOutbox.findUnique({ where: { id: row.id } })).attempts,
      1,
    );
    await prisma.notificationOutbox.update({
      where: { id: row.id },
      data: { nextAttemptAt: new Date(0) },
    });
    notifications.publishNotification = async (event) => {
      published.push(event);
    };

    await publishPendingWelcomeEvents({ eventIds: [row.id] });
    assert.equal(published[0].id, row.id);
    assert.ok((await prisma.notificationOutbox.findUnique({ where: { id: row.id } })).publishedAt);
  });

  it('rolls back account creation when the nested welcome event cannot be stored', async () => {
    const { row } = await account();
    const email = `outbox-test-${randomUUID()}@example.com`;

    const data = withWelcomeEvent({
      email,
      firstName: 'Rollback',
      lastName: 'Tester',
      isEmailVerified: true,
    });

    data.notificationEvents.create.id = row.id;
    await assert.rejects(prisma.user.create({ data }), (error) => error.code === 'P2002');
    assert.equal(await prisma.user.count({ where: { email } }), 0);
    assert.equal(await prisma.notificationOutbox.count({ where: { id: row.id } }), 1);
  });

  it('does not leave an orphan welcome event when the email already exists', async () => {
    const { user } = await account();

    const duplicate = withWelcomeEvent({
      email: user.email,
      firstName: 'Duplicate',
      lastName: 'Tester',
      isEmailVerified: true,
    });

    await assert.rejects(
      prisma.user.create({ data: duplicate }),
      (error) => error.code === 'P2002',
    );
    assert.equal(
      await prisma.notificationOutbox.count({
        where: { id: duplicate.notificationEvents.create.id },
      }),
      0,
    );
    assert.equal(await prisma.notificationOutbox.count({ where: { userId: user.id } }), 1);
  });
});
