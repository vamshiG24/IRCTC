const { randomUUID } = require('node:crypto');

// The worker's link to the primary process, which owns the Kafka connections and background jobs.
function createPrimaryClient() {
  let state = { ready: false };
  let observedAt = 0;
  const pending = new Map();
  process.on('message', (message) => {
    if (message?.type === 'irctc:health') {
      state = message.value;
      observedAt = Date.now();
    }

    if (message?.type === 'irctc:response' && pending.has(message.id)) {
      const task = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(task.timer);
      if (message.error) task.reject(Object.assign(new Error(message.error), { statusCode: 503 }));
      else task.resolve(message.value);
    }
  });
  // Health news older than five seconds is ignored, because the primary may have stopped.
  const fresh = () => process.connected && Date.now() - observedAt < 5000;
  return {
    // Reports whether the service is ready.
    ready: async () => Boolean(fresh() && state.ready),
    // Reports whether live seat counts are arriving.
    inventoryReady: () => Boolean(fresh() && state.inventoryReady),
    // Asks the primary to run a command and waits up to 15 seconds for the answer. The limit of 64
    // waiting calls protects memory when the primary is slow.
    call(command) {
      if (!fresh() || pending.size >= 64) {
        return Promise.reject(
          Object.assign(new Error('Background runtime unavailable'), { statusCode: 503 }),
        );
      }

      return new Promise((resolve, reject) => {
        const id = randomUUID();

        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error('Background command timed out'), { statusCode: 503 }));
        }, 15000);

        pending.set(id, { resolve, reject, timer });
        process.send({ type: 'irctc:request', id, command }, (error) => {
          if (error && pending.has(id)) {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
          }
        });
      });
    },
    // Rejects every waiting call when this worker shuts down.
    close() {
      for (const task of pending.values()) {
        clearTimeout(task.timer);
        task.reject(new Error('HTTP worker stopping'));
      }

      pending.clear();
    },
  };
}

// Lets the primary, or the operating system, stop this worker cleanly.
function bindShutdown(close) {
  if (!process.send) return;
  let stopping = false;

  // Finishes open requests, then exits. Exits by force after 18 seconds.
  async function stop() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 18000);
    deadline.unref();
    try {
      await close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  }

  process.on('message', (message) => {
    if (message?.type === 'irctc:shutdown') stop();
  });
  process.once('disconnect', stop);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}

module.exports = { createPrimaryClient, bindShutdown };
