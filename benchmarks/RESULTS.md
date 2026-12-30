# Verified Benchmark & Concurrency Results

Recorded on `2026-12-28` against the local Docker Compose stack (16 logical CPUs).

## 1. Same-Seat Double-Booking Contention Test (`inventoryservice` + PostgreSQL)

- **Script:** [seat-contention.cjs](./seat-contention.cjs)
- **Scope:** Direct `createHoldService({ prisma, holdSeconds: 300 }).create(...)` calls against the real `irctc_inventory` PostgreSQL database (`100` concurrent `Promise.allSettled` requests competing for the exact same `SL` seat and segment `1 -> 2`, `quantity: 1`). Does **not** include HTTP/gateway, Kafka, or payment checkout.
- **Reproduce (PowerShell):**
  ```powershell
  Get-Content -Raw benchmarks/seat-contention.cjs | docker compose exec -T inventoryservice node -
  ```

| Metric | Result (rerun with saved script) |
| --- | --- |
| Concurrent requests | `100` |
| `HELD` | `1` |
| `REJECTED` (`SELECTED_SEATS_UNAVAILABLE`) | `99` |
| Unexpected errors | `0` |
| `seat_allocations` held rows | `1` |
| `inventory_holds` held rows | `1` |
| Double bookings | `0` |
| Total wall-clock time | `791.27 ms` |
| Latency `p50` / `p95` / `max` | `468.65 ms` / `758.90 ms` / `785.38 ms` |

*(Initial ad-hoc run before saving the script produced the same correctness result: `1 HELD`, `99 REJECTED`, `0` errors, `0` double bookings in `1,096.32 ms`, `p50=607.27 ms`, `p95=1,034.90 ms`, `max=1,090.68 ms`.)*

Synthetic fixture rows are cleaned up automatically in the script's `finally` block.

### 1,000 requests: before and after the quick check

Recorded on `2026-12-30` with the same script and `CONCURRENCY=1000`, inside a Docker container next to a disposable PostgreSQL 18 database, with the service's normal pool of `10` connections.

At 1,000 requests, the old code never sold the seat twice, but about a third of the requests timed out: each one waited for a shared lock while using a database connection. Now each request first checks, without a lock, whether its chosen seat is already taken. Free-looking seats still go through the same locks and checks as before.

| Metric (1,000 requests per run) | Before (`5` runs) | After (`15` runs) |
| --- | --- | --- |
| Runs without errors | `0` | `15` |
| Timed-out requests per run | `305` to `398` (`34%` on average) | `0` |
| `HELD` per run | `1` | `1` |
| Double bookings | `0` | `0` |
| Total wall-clock time | `5.1 s` to `5.2 s` | `1.6 s` to `2.5 s` |
| Latency `p95` | `4.8 s` to `4.9 s` | `1.6 s` to `2.3 s` |

To repeat it, add `-e CONCURRENCY=1000` after `exec -T` in the command above. Results depend on the computer: running the script on Windows against the same database, `2` of `5` runs still had timeouts.

---

## 2. Search Autocomplete Load Benchmark (`k6` + `node:cluster`)

- **Script:** [capacity.k6.js](./capacity.k6.js) (`constant-arrival-rate`, `800 RPS`, `60s`, `GET http://localhost:3000/api/v1/search/locations?q=Delhi`)
- **Tool:** `k6 v2.4.0`
- **Cluster config:** `compose.cluster.yaml` (`GATEWAY_WORKERS=2`, `SEARCH_WORKERS=2`)
- **Scope:** Location autocomplete endpoint through `apigateway` -> `searchservice` (not full booking/payment checkout).

| Metric | Baseline (`1` worker each) | Clustered (`2` workers each) |
| --- | --- | --- |
| Throughput | `762.68 req/s` (`45,798` reqs) | `799.92 req/s` (`48,001` reqs) |
| Dropped iterations | `2,202` (`36.67/s`) | `0` |
| HTTP failed | `17.31%` (`7,928`) | `0.18%` (`89`) |
| Checks passed | `82.68%` | `99.81%` |
| Avg latency | `172.67 ms` | `15.59 ms` |
| Median latency | `110.49 ms` | `8.14 ms` |
| `p(90)` latency | `390.79 ms` | `24.86 ms` |
| `p(95)` latency | `475.25 ms` | `35.81 ms` |
| Max latency | `9.80 s` | `998.88 ms` |
| VUs | `300/300` saturated | `160` peak (`~6` steady) |
| All 4 thresholds | FAIL | PASS |

---

## Resume-Ready Bullets

- Verified **0 double bookings** across **1,000 concurrent seat-hold requests** competing for the same berth directly against PostgreSQL (`1 HELD`, `999 REJECTED`), and cut timeouts from **34% to 0%** with a lock-free check before the locks.
- Scaled the location autocomplete path (`apigateway` + `searchservice`) using `node:cluster` (2 workers each), sustaining **800 RPS** with **0 dropped iterations**, cutting `p95` latency from **`475 ms` to `35.8 ms`** (`-92%`), and reducing failed requests from **`17.31%` to `0.18%`** in `k6`.
