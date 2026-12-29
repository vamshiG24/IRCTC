const { randomUUID } = require('node:crypto');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { nextRetryAt, startPolling } = require('../../shared/polling');
const notifications = require('./notificationProducer');
const { WELCOME_EMAIL, notificationEvent } = require('../../shared/notifications');

// Prisma's nested create commits the account and its welcome event atomically.
function withWelcomeEvent(data) {
  const id = data.id || randomUUID();

  const event = notificationEvent(WELCOME_EMAIL, {
    userId: id,
    email: data.email,
    firstName: data.firstName,
  });

  return { ...data, id, notificationEvents: { create: { id: event.id, payload: event } } };
}

// Sends waiting welcome emails to Kafka and schedules a retry for any that fail.
async function publishPendingWelcomeEvents({ limit = 20, eventIds } = {}) {
  const rows = await prisma.notificationOutbox.findMany({
    where: {
      publishedAt: null,
      nextAttemptAt: { lte: new Date() },
      ...(eventIds ? { id: { in: eventIds } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  for (const row of rows) {
    try {
      await notifications.publishNotification(row.payload);
      await prisma.notificationOutbox.update({
        where: { id: row.id },
        data: { publishedAt: new Date() },
      });
    } catch {
      const attempts = row.attempts + 1;
      await prisma.notificationOutbox.update({
        where: { id: row.id },
        data: {
          attempts,
          nextAttemptAt: nextRetryAt(attempts),
        },
      });
      logger.warn('Welcome event publication will be retried', { eventId: row.id, attempts });
    }
  }

  return rows.length;
}

// Checks for waiting work every second. Returns a function that stops it.
function startWelcomePublisher() {
  return startPolling(publishPendingWelcomeEvents, {
    // The loop tries again by itself; this only logs the failure.
    onError: () => logger.error('Welcome outbox polling failed'),
  });
}

module.exports = { withWelcomeEvent, publishPendingWelcomeEvents, startWelcomePublisher };
