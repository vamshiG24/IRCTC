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

- Verified **0 double bookings** across **100 concurrent seat-hold requests** competing for the same berth directly against PostgreSQL (`1 HELD`, `99 REJECTED`, `0` errors in `0.79s–1.1s`) using `FOR UPDATE OF s SKIP LOCKED` and advisory locks.
- Scaled the location autocomplete path (`apigateway` + `searchservice`) using `node:cluster` (2 workers each), sustaining **800 RPS** with **0 dropped iterations**, cutting `p95` latency from **`475 ms` to `35.8 ms`** (`-92%`), and reducing failed requests from **`17.31%` to `0.18%`** in `k6`.
