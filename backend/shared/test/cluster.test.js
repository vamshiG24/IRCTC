const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { workerCount } = require('../httpCluster');
test('worker counts support single process, explicit counts and CPU-aware auto', () => {
  assert.equal(workerCount(), 1);
  assert.equal(workerCount('auto', 8), 8);
  assert.equal(workerCount('4'), 4);
  for (const value of ['0', '-1', '1.5', 'x', '257', '2abc']) {
    assert.throws(() => workerCount(value));
  }
});
test(
  'cluster shares TCP port, keeps one primary runtime, replaces crashed workers and shuts down',
  { timeout: 30000 },
  async (t) => {
    const child = fork(require.resolve('./fixtures/cluster'), {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    let stderr = '';
    child.stderr.on('data', (part) => {
      stderr += part;
    });

    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );

    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.send({ type: 'irctc:shutdown' });
      }

      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    });

    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No worker listened: ' + stderr)), 10000);
      child.once('message', (value) => {
        clearTimeout(timeout);
        resolve(value.port);
      });
      child.once('exit', () => {
        clearTimeout(timeout);
        reject(new Error('Cluster exited: ' + stderr));
      });
    });
    const get = async (path = '/') => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { Connection: 'close' },
        signal: AbortSignal.timeout(3000),
      });

      return { status: response.status, body: await response.json() };
    };
    const waitFor = async (fn) => {
      const end = Date.now() + 7000;
      while (Date.now() < end) {
        if (await fn()) return;
        await delay(100);
      }

      assert.fail('Cluster state did not converge');
    };

    const pids = new Set();
    await waitFor(async () => {
      const result = await get();
      if (result.status === 200) pids.add(result.body.pid);
      return pids.size === 2;
    });
    assert.deepEqual((await get('/command/state')).body, { starts: 1 });
    assert.equal((await get('/command/toString')).status, 503);
    await get('/command/pause');
    await waitFor(async () => (await get()).status === 503);
    await get('/command/resume');
    await waitFor(async () => (await get()).status === 200);
    const crashed = (await get('/crash')).body.pid;
    const replacements = new Set();
    await waitFor(async () => {
      try {
        const result = await get();
        replacements.add(result.body.pid);
      } catch {}

      return [...replacements].some((pid) => !pids.has(pid));
    });
    assert.ok(crashed);
    assert.deepEqual((await get('/command/state')).body, { starts: 1 });
    child.send({ type: 'irctc:shutdown' });
    const result = await exited;
    assert.equal(result.code, 0, stderr);
    await assert.rejects(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) }));
  },
);
test('HTTP workers close when their primary disappears', { timeout: 15000 }, async (t) => {
  const child = fork(require.resolve('./fixtures/cluster'), {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });

  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('No worker listened')), 7000);
    child.once('message', (value) => {
      clearTimeout(timeout);
      resolve(value.port);
    });
  });

  const exit = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exit;
  const deadline = Date.now() + 5000;
  let closed = false;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}`, {
        headers: { Connection: 'close' },
        signal: AbortSignal.timeout(1000),
      });
    } catch {
      closed = true;
      break;
    }

    await delay(100);
  }

  assert.equal(closed, true);
});
