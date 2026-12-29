const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { describe, it } = require('node:test');
const { createNotificationConsumer } = require('../consumers/notifications');
const { NotificationError } = require('../services/email');

function fixture(handleEmail, failDlq = false) {
  const actions = [];
  let callback;

  const consumer = {
    events: { GROUP_JOIN: 'join', CRASH: 'crash', DISCONNECT: 'disconnect' },
    on() {},
    connect: async () => {},
    subscribe: async () => {},
    run: async (options) => {
      assert.equal(options.autoCommit, false);
      callback = options.eachMessage;
    },
    commitOffsets: async (offsets) => {
      actions.push({ type: 'commit', offsets });
    },
  };
  const producer = {
    connect: async () => {},
    send: async (record) => {
      if (failDlq) throw new Error('Broker unavailable');
      actions.push({ type: 'dlq', record });
    },
  };
  const worker = createNotificationConsumer({
    kafka: { consumer: () => consumer, producer: () => producer },
    config: { kafkaGroupId: 'test', notificationTopic: 'notifications', dlqTopic: 'dlq' },
    logger: { info() {}, error() {} },
    handleEmail: async (...args) => {
      actions.push({ type: 'handle' });
      return handleEmail(...args);
    },
  });

  const event = { id: randomUUID() };
  return {
    worker,
    actions,
    event,
    run: () =>
      callback({
        topic: 'notifications',
        partition: 0,
        message: { offset: '9007199254740993', value: Buffer.from(JSON.stringify(event)) },
        heartbeat: async () => {},
      }),
  };
}

describe('notification offset commits and infrastructure failures', () => {
  it('commits only after the email handler has persisted its result', async () => {
    const f = fixture(async () => ({ status: 'sent' }));
    await f.worker.start();
    await f.run();
    assert.deepEqual(
      f.actions.map((action) => action.type),
      ['handle', 'commit'],
    );
    assert.equal(f.actions[1].offsets[0].offset, '9007199254740994');
  });
  it('commits duplicate handling without sending to the DLQ', async () => {
    const f = fixture(async () => ({ status: 'duplicate' }));
    await f.worker.start();
    await f.run();
    assert.deepEqual(
      f.actions.map((action) => action.type),
      ['handle', 'commit'],
    );
  });
  it('keeps database failures uncommitted and marks them retriable for KafkaJS', async () => {
    const f = fixture(async () => {
      throw new Error('Private database details');
    });

    await f.worker.start();
    await assert.rejects(
      f.run(),
      (error) => error.retriable === true && !error.message.includes('Private'),
    );
    assert.deepEqual(
      f.actions.map((action) => action.type),
      ['handle'],
    );
  });
  it('acknowledges the DLQ before committing a permanent delivery failure', async () => {
    const f = fixture(async () => {
      throw new NotificationError('EMAIL_DELIVERY_FAILED');
    });

    await f.worker.start();
    await f.run();
    assert.deepEqual(
      f.actions.map((action) => action.type),
      ['handle', 'dlq', 'commit'],
    );
    const record = JSON.parse(f.actions[1].record.messages[0].value);
    assert.equal(record.eventId, f.event.id);
    assert.equal(record.reason, 'EMAIL_DELIVERY_FAILED');
  });
  it('does not commit if DLQ publication fails', async () => {
    const f = fixture(async () => {
      throw new NotificationError('EMAIL_DELIVERY_FAILED');
    }, true);

    await f.worker.start();
    await assert.rejects(f.run(), /Broker unavailable/);
    assert.deepEqual(
      f.actions.map((action) => action.type),
      ['handle'],
    );
  });
});
