const { randomUUID } = require('node:crypto');

// One Kafka consumer pattern shared by every service:
//
//   message -> parse -> handle -> commit offset
//                         |
//                         |- bad message (PermanentError): send to the dead-letter
//                         |  topic, then commit, so it cannot block the queue
//                         '- temporary problem (database down): do not commit, so
//                            Kafka delivers the same message again
//
// The offset is committed only after the work is saved. A crash can therefore repeat
// a message but never lose one, which is why every handler ignores duplicate events.

const UUID_LIKE = /^[a-f0-9-]{36}$/i;

// Returns the event ID when it looks valid, so a broken message can still be traced.
function readEventId(input) {
  return typeof input?.id === 'string' && UUID_LIKE.test(input.id) ? input.id : null;
}

// Builds a Kafka consumer that never loses a message. The offset moves forward only after the work
// is saved, temporary failures are retried, and messages that can never succeed go to a
// dead-letter topic.
function createReliableConsumer({
  kafka,
  logger,
  groupId,
  topics,
  dlqTopic,
  handle,
  PermanentError,
  errorCodes, // { message, json }: codes for an unreadable message and invalid JSON
  logMessages, // { retry, deadLetter, crash }: crash is optional
  maxMessageBytes = 900000,
  maxBytesPerPartition = 2097152,
}) {
  const consumer = kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
    sessionTimeout: 60000,
    heartbeatInterval: 3000,
    maxBytesPerPartition,
  });
  const producer = kafka.producer({
    allowAutoTopicCreation: false,
    idempotent: true,
    maxInFlightRequests: 1,
  });

  // `ready` feeds each service's /ready endpoint.
  const state = { ready: false };
  consumer.on(consumer.events.GROUP_JOIN, () => {
    state.ready = true;
  });
  consumer.on(consumer.events.CRASH, () => {
    state.ready = false;
    if (logMessages.crash) logger.error(logMessages.crash);
  });
  consumer.on(consumer.events.DISCONNECT, () => {
    state.ready = false;
  });

  // Turns the raw bytes into an object, rejecting empty, oversized or invalid messages.
  function parseMessage(message) {
    if (!message.value || message.value.length > maxMessageBytes) {
      throw new PermanentError(errorCodes.message);
    }

    try {
      return JSON.parse(message.value.toString('utf8'));
    } catch {
      throw new PermanentError(errorCodes.json);
    }
  }

  // Records why a message failed. Only its ID, reason and position are kept, because
  // the message itself may hold emails or encrypted codes.
  async function sendToDeadLetter({ topic, partition, message, input, error }) {
    const eventId = readEventId(input);
    const record = {
      id: randomUUID(),
      eventId,
      reason: error.code,
      source: { topic, partition, offset: message.offset },
      failedAt: new Date().toISOString(),
    };

    await producer.send({
      topic: dlqTopic,
      acks: -1,
      messages: [{ key: eventId, value: JSON.stringify(record) }],
    });
    logger.error(logMessages.deadLetter, { eventId, reason: error.code });
  }

  // Handles one message, then moves the offset forward.
  async function processMessage({ topic, partition, message, heartbeat }) {
    let input;
    // Slow work must keep sending heartbeats or Kafka gives the partition away.
    const heartbeatTimer = setInterval(() => heartbeat().catch(() => {}), 5000);
    try {
      try {
        input = parseMessage(message);
        await handle(input, { topic, heartbeat });
      } catch (error) {
        if (!(error instanceof PermanentError)) {
          // KafkaJS only restarts for retriable errors. The offset stays uncommitted.
          const retry = new Error(logMessages.retry);
          retry.retriable = true;
          throw retry;
        }

        await sendToDeadLetter({ topic, partition, message, input, error });
      }

      // The committed offset is the next message to read. BigInt keeps large offsets exact.
      const nextOffset = (BigInt(message.offset) + 1n).toString();
      await consumer.commitOffsets([{ topic, partition, offset: nextOffset }]);
    } finally {
      clearInterval(heartbeatTimer);
    }
  }

  // Connects to Kafka and starts reading. Offsets are committed by hand, never on a timer.
  async function start() {
    await producer.connect();
    await consumer.connect();
    await consumer.subscribe({ topics, fromBeginning: true });
    await consumer.run({ autoCommit: false, eachMessage: processMessage });
  }

  // Lets the current message finish, then disconnects.
  async function stop() {
    state.ready = false;
    await consumer.stop();
    await consumer.disconnect();
    await producer.disconnect();
  }

  return { start, stop, state, consumer };
}

module.exports = { createReliableConsumer };
