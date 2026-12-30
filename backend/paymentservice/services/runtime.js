const { createPayments } = require('./payments');
const { createConsumer } = require('./consumer');
const { startPolling } = require('../../shared/polling');

// Connects the parts of the payment service and starts its background jobs.
function createRuntime({ prisma, kafka, config, logger }) {
  const payments = createPayments({ prisma, config, logger });
  const consumer = createConsumer({ kafka, config, logger, handler: payments });

  const producer = kafka.producer({
    allowAutoTopicCreation: false,
    idempotent: true,
    maxInFlightRequests: 1,
  });

  let stopPolling;

  // Sends the oldest waiting payment result to Kafka, or schedules another try.
  async function publishNext(db) {
    const [row] = await db.$queryRaw`
      SELECT * FROM payment_outbox WHERE published_at IS NULL AND next_attempt_at <= now()
      ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`;

    if (!row) return;
    try {
      await producer.send({
        topic: config.eventTopic,
        acks: -1,
        messages: [{ key: row.booking_id, value: JSON.stringify(row.payload) }],
      });
      await db.paymentOutbox.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
    } catch {
      await db.paymentOutbox.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + 5000) },
      });
    }
  }

  // Publishes one result inside a transaction.
  async function publish() {
    await prisma.$transaction(publishNext, { timeout: 25000 });
  }

  // Opens orders, sends refunds and publishes results. The two jobs run side by side, so a
  // slow payment provider does not delay publishing.
  async function runCycle() {
    const results = await Promise.allSettled([payments.run(), publish()]);
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('Payment background cycle failed');
    }
  }

  // Checks the settings and connections, then starts the consumer and the repeating jobs.
  async function start() {
    if (!config.paymentEventSecret || config.paymentEventSecret.length < 32) {
      throw new Error('Configure payment event secret');
    }

    await prisma.$queryRaw`SELECT attempt_id FROM payments LIMIT 0`;
    await producer.connect();
    await consumer.start();
    stopPolling = startPolling(runCycle, {
      intervalMs: 500,
      // The loop tries again by itself; this only logs the failure.
      onError: () => logger.error('Payment background cycle will be retried'),
    });
  }

  // Lets the current cycle finish, then disconnects.
  async function stop() {
    if (stopPolling) await stopPolling();
    await consumer.stop();
    await producer.disconnect();
  }

  // Ready means the database answers and the Kafka consumer is running.
  async function ready() {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return consumer.state.ready;
    } catch {
      return false;
    }
  }

  return { payments, start, stop, ready, publish, consumer };
}

module.exports = { createRuntime };
