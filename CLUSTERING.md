# Multicore HTTP workers

Gateway and Search now support Node's built-in process cluster. The default remains one process for baseline comparisons. Other services keep their existing startup behavior. No packages were added.

`WEB_CONCURRENCY=auto` selects `os.availableParallelism()` HTTP workers (maximum 256). An explicit number from 1 to 256 is accepted. `GATEWAY_WORKERS` or `SEARCH_WORKERS` overrides the generic value for native startup. Each worker has its own Node event loop; the primary distributes **new TCP connections** round-robin on the existing port. Keep-alive requests on one connection stay on its assigned worker. `auto` uses the CPUs available to Node in that process/container; it does not dedicate a core to each worker or guarantee higher throughput.

## Process ownership

- Gateway primary supervises workers. Each HTTP worker owns its Redis connection, upstream connection pools, health checks and circuit breakers. Redis-backed sessions and rate-limit counters are shared. Circuit breaker state and upstream concurrency limits are per worker, so aggregate upstream concurrency grows with worker count.
- Search primary alone owns Kafka consumers, PostgreSQL projection pool, indexing/synchronization loops and background readiness checks. Search HTTP workers own only the Express app and Elasticsearch connections; they create no additional PostgreSQL pools or Kafka consumers.
- Search workers receive primary readiness every second and report unavailable if the heartbeat is older than five seconds. Availability projections also use the primary's inventory-consumer readiness. Admin reindex commands go to the primary over bounded IPC (15-second timeout), preserving one indexing owner.
- Crashed HTTP workers are replaced with backoff. Excessive crashes stop the primary for container supervision to recover. Workers must listen within 30 seconds. IPC shutdown drains workers, closes their clients, then stops the Search background runtime. Primary loss also shuts down orphaned workers.

## Run a cluster manually

For Docker, merge the optional override:

```powershell
cd E:\desktop\IRCTC
docker compose -f compose.yaml -f compose.cluster.yaml up -d --build apigateway searchservice
docker compose logs --tail 60 apigateway searchservice
```

Look for `Starting HTTP cluster` with `workers` and `availableCpus`, then one `HTTP worker listening` entry per process. Ports remain 3000 and 3004. No additional backend ports are published.

Both services share the same Docker CPU/memory budget with Elasticsearch, PostgreSQL and the other services. For a laptop, begin with two or four workers per service rather than assuming `auto` is faster. Set these in the root `.env` or current PowerShell session before Compose:

```powershell
$env:GATEWAY_WORKERS = '2'
$env:SEARCH_WORKERS = '2'
```

Use `'auto'` to allow a worker per available CPU. Do not run multiple primaries for Search just to add HTTP workers; this change keeps the background runtime in one primary per service container.

For native Node development, set `$env:WEB_CONCURRENCY='auto'`, then `npm start` in the relevant service directory. A value of `1` runs the original single-process server. Use Docker/Linux for benchmark comparisons; Windows also has integration coverage for shared TCP listening and worker lifecycle.

## Compare with the existing k6 test

Keep the query, dataset, benchmark rate limit, k6 VU allocation and test duration identical. Restore single-process containers for the baseline:

```powershell
docker compose -f compose.yaml -f compose.benchmark.yaml up -d --no-deps --force-recreate apigateway searchservice
```

Enable clustering while retaining the benchmark's rate-limit override:

```powershell
docker compose -f compose.yaml -f compose.benchmark.yaml -f compose.cluster.yaml up -d --build apigateway searchservice
```

After readiness is healthy, warm up and run your same `k6 run -e RPS=800 benchmarks/capacity.k6.js` manually. Compare achieved RPS, dropped iterations, errors, p95/p99, CPU and memory over repeated runs. A hot, single-query autocomplete benchmark is not whole-system capacity. The load generator can still be the bottleneck; more workers can increase memory and downstream pressure.

Restore normal configuration after benchmarking:

```powershell
docker compose up -d --no-deps --force-recreate apigateway searchservice
```

## Verify lifecycle behavior

```powershell
node --test backend/shared/test/cluster.test.js
```

The tests start an isolated two-worker HTTP fixture, check shared port distribution, one background owner, IPC command validation, readiness changes, worker crash replacement and graceful shutdown. They do not run a load benchmark or connect to project databases.

Reference: [Node.js cluster](https://nodejs.org/docs/latest-v22.x/api/cluster.html).
