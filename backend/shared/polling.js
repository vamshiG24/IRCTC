// Small helpers for background work that repeats forever, such as publishing
// outbox events, indexing search documents and expiring seat holds.

// How long to wait after a failure. The wait doubles each time and is capped, so a
// broken dependency is not hit in a tight loop.
function retryDelayMs(attempts, { baseMs = 1000, maxMs = 60000 } = {}) {
  return Math.min(maxMs, baseMs * 2 ** Math.min(attempts, 6));
}

// The time at which a failed job may be tried again.
function nextRetryAt(attempts, { now = Date.now(), ...options } = {}) {
  return new Date(now + retryDelayMs(attempts, options));
}

// Calls `processOne` until it returns false (nothing left) or `limit` is reached.
// The limit stops one busy queue from holding up shutdown. Returns how many it did.
async function repeatUntilIdle(processOne, limit) {
  let count = 0;
  while (count < limit && (await processOne())) count++;
  return count;
}

// Runs `work`, waits, then runs it again. The next run is only scheduled after the
// previous one ends, so two runs never overlap. Returns a function that stops the
// loop and waits for the run in progress.
function startPolling(work, { onError, intervalMs = 1000 }) {
  let stopped = false;
  let timer;
  let pending;

  // Starts one run and schedules the following one.
  function tick() {
    pending = work()
      .catch(onError)
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  }

  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}

module.exports = { retryDelayMs, nextRetryAt, repeatUntilIdle, startPolling };
