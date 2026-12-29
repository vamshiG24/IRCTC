const assert = require('node:assert/strict');
const { test } = require('node:test');
const { percentile, summarize, exercise } = require('./metrics.cjs');
test('nearest-rank percentiles and empty samples', () => {
  assert.equal(percentile([10, 20, 30, 40], 0.5), 20);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 40);
  assert.equal(percentile([], 0.99), null);
});
test('throughput uses actual wall time and errors remain visible', () => {
  const result = summarize([30, 10, 20, 40], 2, { 200: 3, 503: 1 }, 1);
  assert.equal(result.requestsPerSecond, 2);
  assert.equal(result.errorPercent, 25);
  assert.equal(result.latencyMs.p50, 20);
  assert.equal(result.latencyMs.max, 40);
});
test('load generation records HTTP and network failures', async () => {
  let calls = 0;

  const result = await exercise({
    concurrency: 2,
    seconds: 0.01,
    request: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (++calls % 2) throw new Error('Simulated network error');
      return { status: 503, ok: false };
    },
  });

  assert.ok(result.requests >= 2);
  assert.equal(result.errors, result.requests);
  assert.ok(result.statuses.NETWORK_ERROR);
  assert.ok(result.statuses['503']);
});
