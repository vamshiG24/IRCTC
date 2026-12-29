const fs = require('node:fs');
const path = require('node:path');
module.exports = function writeReport(report) {
  const directory = path.join(__dirname, 'results');
  fs.mkdirSync(directory, { recursive: true });
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  let md = `# IRCTC local service-HTTP baseline\n\nMeasured: ${report.startedAt}\n\n${report.scope}\n\n`;
  md += `Dataset: ${report.dataset.schedules} searchable schedules; ${report.dataset.coaches} coaches, ${report.dataset.seats} seats and 3 stops in one materialized run. Warmup ${report.settings.warmupSeconds}s and measured duration ${report.settings.durationSeconds}s per read scenario/concurrency.\n\n`;
  md +=
    '| Scenario | Concurrency | Requests/s | p50 ms | p95 ms | p99 ms | Errors |\n|---|---:|---:|---:|---:|---:|---:|\n';
  for (const row of report.reads) {
    md += `| ${row.scenario} | ${row.concurrency} | ${row.requestsPerSecond} | ${row.latencyMs.p50} | ${row.latencyMs.p95} | ${row.latencyMs.p99} | ${row.errors}/${row.requests} |\n`;
  }

  md +=
    '\n| Same-seat race | Winners | Expected failures | Unexpected states | Enqueue p95 ms | Outcome p95 ms |\n|---|---:|---:|---:|---:|---:|\n';
  for (const row of report.races) {
    md += `| ${row.contenders} requests | ${row.winners} | ${row.expectedConflicts} | ${row.unexpected} | ${row.enqueue.latencyMs.p95} | ${row.outcome.latencyMs.p95} |\n`;
  }

  md += `\nCorrectness checks: **${report.correctnessPassed ? 'PASS' : 'FAIL'}**. Each race must produce one hold, no overlapping duplicate allocation, and no payment commands for failed reservations.\n\nRuntime: Node ${report.runtime.node}, ${report.runtime.platform}/${report.runtime.arch}; ${report.runtime.availableParallelism} available CPUs reported by the runtime. Peak combined server/load-generator RSS: ${report.runtime.peakRssMiB} MiB.\n\n`;
  md +=
    'Limits: closed-loop load generator and HTTP apps share one Node process; real PostgreSQL/Elasticsearch share the local Docker host with existing project services. Fixed future journey clock. Seeding/warmup excluded; latencies include unsuccessful requests. Small samples give noisy tail percentiles. Gateway, JWT authentication, rate limits, Kafka delivery, Payment, email, frontend and cross-machine deployment are excluded. Throughput is a local observation, not a production capacity claim. JSON includes counts, statuses and timing definitions.\n';
  for (const target of [id, 'latest']) {
    fs.writeFileSync(path.join(directory, target + '.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(directory, target + '.md'), md);
  }

  console.log('Report written: benchmarks/results/latest.md');
};
