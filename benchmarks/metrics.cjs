const { performance } = require('node:perf_hooks');

// Finds the value below which a share of the results fall. p95 means 95% were at least this fast.
const percentile = (sorted, fraction) =>
  sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : null;

// Turns raw timings into the numbers shown in the report.
function summarize(samples, seconds, statuses, errors) {
  const sorted = [...samples].sort((a, b) => a - b);
  // Rounds to two decimals.
  const round = (value) => (value === null ? null : Math.round(value * 100) / 100);
  return {
    requests: samples.length,
    elapsedSeconds: round(seconds),
    requestsPerSecond: round(samples.length / seconds),
    errors,
    errorPercent: round(samples.length ? (errors / samples.length) * 100 : 0),
    statuses,
    latencyMs: {
      p50: round(percentile(sorted, 0.5)),
      p95: round(percentile(sorted, 0.95)),
      p99: round(percentile(sorted, 0.99)),
      max: round(sorted.at(-1) ?? null),
    },
  };
}

// Sends requests from several parallel loops until the time is up.
async function exercise({ concurrency, seconds, request }) {
  const start = performance.now();
  const deadline = start + seconds * 1000;
  const samples = [];
  const statuses = {};

  let errors = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const at = performance.now();
        let status = 'NETWORK_ERROR';
        try {
          const result = await request();
          status = String(result.status);
          if (!result.ok) errors++;
        } catch {
          errors++;
        }

        samples.push(performance.now() - at);
        statuses[status] = (statuses[status] || 0) + 1;
      }
    }),
  );
  return {
    concurrency,
    ...summarize(samples, (performance.now() - start) / 1000, statuses, errors),
  };
}

module.exports = { percentile, summarize, exercise };
