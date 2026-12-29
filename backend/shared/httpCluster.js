const cluster = require('node:cluster');
const { availableParallelism } = require('node:os');

// Runs an HTTP service on several CPU cores.
//
//   primary process: background work (Kafka, polling), health checks, restarts
//   worker processes: answer HTTP requests, sharing one port
//
// Keeping background work in the primary means it runs once, not once per worker.

// Reads the worker setting: a number, or "auto" for one worker per CPU core.
function workerCount(value = '1', cpus = availableParallelism()) {
  if (value === 'auto') return Math.min(256, cpus);
  if (!/^[1-9]\d*$/.test(String(value)) || Number(value) > 256) {
    throw new Error('Worker count must be auto or an integer from 1 to 256');
  }

  return Number(value);
}

// Starts the primary process, which then starts and watches the workers.
function launch({
  service,
  workers,
  workerFile,
  primary = () => ({}),
  logger = console,
  onListening,
}) {
  if (!cluster.isPrimary) throw new Error('Cluster launcher must run in the primary process');
  cluster.schedulingPolicy = cluster.SCHED_RR;
  cluster.setupPrimary({ exec: workerFile });
  let context;
  let stopping = false;
  let timer;
  let checking = false;
  let snapshot = { ready: false };
  let crashes = [];
  const restartTimers = new Set();

  // Sends a message to a worker, ignoring one that has already disconnected.
  const send = (worker, message) => {
    if (worker.isConnected()) worker.send(message, () => {});
  };

  // Checks health once and shares the result with every worker, so each worker does not query the
  // database itself.
  async function heartbeat() {
    if (checking || stopping) return;
    checking = true;
    try {
      snapshot = { ready: true, ...(context.health ? await context.health() : {}) };
    } catch {
      snapshot = { ready: false };
    } finally {
      checking = false;
    }

    if (!stopping) {
      for (const worker of Object.values(cluster.workers)) {
        send(worker, { type: 'irctc:health', value: snapshot });
      }
    }
  }

  // Stops the workers first, then the background work. Exits by force after 55 seconds.
  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    for (const pending of restartTimers) clearTimeout(pending);

    const deadline = setTimeout(() => {
      for (const worker of Object.values(cluster.workers)) worker.kill('SIGKILL');
      process.exit(1);
    }, 55000);

    try {
      await Promise.all(Object.values(cluster.workers).map(stopWorker));
      if (context?.stop) await context.stop();
    } catch {
      code = 1;
      logger.error('Cluster shutdown failed', { service });
    }

    clearTimeout(deadline);
    process.exit(code);
  }

  // Runs a command a worker asked for, such as "reindex", and sends the answer back. Only the
  // commands listed by the primary are allowed.
  async function answerWorker(worker, message) {
    if (
      message?.type !== 'irctc:request' ||
      typeof message.id !== 'string' ||
      message.id.length > 80
    ) {
      return;
    }

    const handler =
      Object.hasOwn(context.commands || {}, message.command) && context.commands[message.command];

    try {
      if (stopping || !handler) throw new Error();
      const value = await handler();
      send(worker, { type: 'irctc:response', id: message.id, value });
    } catch {
      send(worker, {
        type: 'irctc:response',
        id: message.id,
        error: 'Background runtime is temporarily unavailable',
      });
    }
  }

  // Replaces a worker that died. Too many crashes in one minute mean the service itself is
  // broken, so the whole process stops instead of restarting forever.
  function replaceWorker(worker) {
    crashes = crashes.filter((at) => Date.now() - at < 60000);
    crashes.push(Date.now());
    logger.warn('HTTP worker exited; replacement scheduled', {
      service,
      pid: worker.process.pid,
    });
    if (crashes.length > workers * 5) {
      logger.error('Worker restart budget exceeded', { service });
      shutdown(1);
      return;
    }

    const pending = setTimeout(
      () => {
        restartTimers.delete(pending);
        fork();
      },
      Math.min(5000, crashes.length * 250),
    );

    restartTimers.add(pending);
  }

  // Starts one worker and watches it. A worker that is not listening after 30 seconds is killed.
  function fork() {
    if (stopping) return;
    const worker = cluster.fork();

    const startup = setTimeout(() => {
      logger.error('HTTP worker startup timed out', { service });
      worker.kill('SIGKILL');
    }, 30000);

    worker.once('listening', (address) => {
      clearTimeout(startup);
      onListening?.(address);
      logger.info('HTTP worker listening', {
        service,
        pid: worker.process.pid,
        port: address.port,
      });
    });
    worker.once('online', () => send(worker, { type: 'irctc:health', value: snapshot }));
    worker.on('message', (message) => answerWorker(worker, message));
    worker.once('error', () => logger.error('HTTP worker process error', { service }));
    worker.once('exit', () => {
      clearTimeout(startup);
      if (!stopping) replaceWorker(worker);
    });
  }

  // Asks one worker to finish its requests, and kills it if that takes over 20 seconds.
  function stopWorker(worker) {
    return new Promise((resolve) => {
      worker.once('exit', resolve);
      send(worker, { type: 'irctc:shutdown' });
      const kill = setTimeout(() => worker.kill('SIGKILL'), 20000);
      kill.unref();
      worker.once('exit', () => clearTimeout(kill));
    });
  }

  // Starts the background work first, so workers only take requests when it is running.
  async function start() {
    context = primary();
    if (context.start) await context.start();
    if (stopping) return;
    await heartbeat();
    if (stopping) return;
    logger.info('Starting HTTP cluster', {
      service,
      workers,
      availableCpus: availableParallelism(),
      pid: process.pid,
    });
    for (let index = 0; index < workers; index++) fork();
    timer = setInterval(heartbeat, 1000);
  }

  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown());
  process.on('message', (message) => {
    if (message?.type === 'irctc:shutdown') shutdown();
  });
  start().catch(() => {
    logger.error('Cluster startup failed', { service });
    shutdown(1);
  });
}

module.exports = { workerCount, launch };
