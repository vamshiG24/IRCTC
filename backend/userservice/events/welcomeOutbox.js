const { randomUUID } = require('node:crypto');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const notifications = require('./notificationProducer');
const { WELCOME_EMAIL, notificationEvent } = require('../../shared/notifications');

// Prisma's nested create commits the account and its welcome event atomically.
function withWelcomeEvent(data) {
  const id = data.id || randomUUID();
  const event = notificationEvent(WELCOME_EMAIL, { userId: id, email: data.email, firstName: data.firstName });
  return { ...data, id, notificationEvents: { create: { id: event.id, payload: event } } };
}

async function publishPendingWelcomeEvents({ limit = 20, eventIds } = {}) {
  const rows = await prisma.notificationOutbox.findMany({
    where: { publishedAt: null, nextAttemptAt: { lte: new Date() }, ...(eventIds ? { id: { in: eventIds } } : {}) },
    orderBy: { createdAt: 'asc' }, take: limit,
  });
  for (const row of rows) {
    try {
      await notifications.publishNotification(row.payload);
      await prisma.notificationOutbox.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
    } catch {
      const attempts = row.attempts + 1;
      await prisma.notificationOutbox.update({ where: { id: row.id }, data: {
        attempts, nextAttemptAt: new Date(Date.now() + Math.min(60000, 1000 * 2 ** Math.min(attempts, 6))),
      } });
      logger.warn('Welcome event publication will be retried', { eventId: row.id, attempts });
    }
  }
  return rows.length;
}

function startWelcomePublisher() {
  let stopped = false;
  let timer;
  let pending;
  function tick() {
    pending = publishPendingWelcomeEvents().catch(() => {
      logger.error('Welcome outbox polling failed');
    }).finally(() => {
      if (!stopped) timer = setTimeout(tick, 1000);
    });
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}

module.exports = { withWelcomeEvent, publishPendingWelcomeEvents, startWelcomePublisher };
