const { createFares } = require('./fares');
const { createNotifications } = require('./notifications');
const { createBookings } = require('./bookings');
const { createInventoryClient } = require('./inventoryClient');
const { createSaga } = require('./saga');
const { createEventHandler } = require('./events');
const { createConsumer } = require('../consumers/events');
const { createPublisher } = require('./publisher');
const { startPolling } = require('../../shared/polling');

// Connects the parts of the booking service: the saga, the Kafka consumer, the outbox publisher
// and the email jobs.
function createRuntime({ prisma, kafka, config, logger }) {
  const inventory = createInventoryClient({ config });
  const saga = createSaga({ prisma, inventory, config, logger });
  const handler = createEventHandler({ prisma, config });
  const consumer = createConsumer({ kafka, config, handler, logger });

  const producer = kafka.producer({
    allowAutoTopicCreation: false,
    idempotent: true,
    maxInFlightRequests: 1,
  });
  const publisher = createPublisher({
    prisma,
    logger,
    // Email events and payment commands go to different topics.
    send: (event, key) =>
      producer.send({
        topic: event.type.startsWith('booking.')
          ? config.notificationTopic
          : config.paymentCommandTopic,
        acks: -1,
        messages: [{ key, value: JSON.stringify(event) }],
      }),
  });

  const notifications = createNotifications({ prisma, config });
  const stops = [];

  // Repeats a background job every second and logs a failed run instead of crashing.
  function poll(work) {
    return startPolling(work, { onError: () => logger.error('Booking background cycle failed') });
  }

  // Checks the settings and connections, then starts the three background jobs.
  async function start() {
    for (const value of [config.bookingInventorySecret, config.paymentEventSecret]) {
      if (!value || value.length < 32) throw new Error('Configure booking integration secrets');
    }

    await prisma.$queryRaw`SELECT id FROM bookings LIMIT 0`;
    await producer.connect();
    await consumer.start();
    stops.push(
      poll(() => saga.run()),
      poll(() => publisher.run()),
      poll(() => notifications.run()),
    );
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

  // Lets running jobs finish, then disconnects.
  async function stop() {
    for (const stop of stops) await stop();
    await consumer.stop();
    await producer.disconnect();
    inventory.close();
  }

  return {
    start,
    stop,
    ready,
    saga,
    consumer,
    publisher,
    notifications,
    fares: createFares({ prisma }),
    bookings: createBookings({ prisma, config }),
  };
}

module.exports = { createRuntime };
