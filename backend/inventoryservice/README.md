# Inventory service — foundation

Private service on port **3005**, behind API gateway **3000**. It owns the PostgreSQL database/role `irctc_inventory`. Prisma models describe dated train runs, their stop occurrences, coaches, seats, segment allocations, catalogue snapshots/dependencies, durable jobs, processed events, outbox, startup checkpoint, and cancellation audit history. JWT/session verification stays in the gateway.

This phase implements catalogue consumption, dated inventory initialization, live segment availability reads, run cancellation, and availability-event publication. **Creating holds, confirming/releasing bookings, payments/refunds, and live train-position ingestion are not exposed yet.** The allocation model and expired-hold cleanup prepare for those APIs. Search's existing timetable APIs still do not consume inventory availability events; that separate cache integration is pending. Use Inventory's API for current counts.

## Start

From the repository root:

```powershell
docker compose up -d --build
docker compose logs -f inventoryservice
```

Compose creates the service database/role and applies Prisma migrations through the one-shot `inventoryservice-migrate` job. It uses the private application/data Docker networks; port 3005 is not published. Existing pgAdmin (localhost:8081) can inspect `irctc_inventory`; Kafka UI (localhost:8082) can inspect its group/topics. There is no additional GUI/container to install.

The ignored `backend/inventoryservice/.env` has independent generated database credentials and the existing gateway/catalogue-sync keys. For another checkout copy `.env.example`, set an independent database password, and copy the matching `GATEWAY_SHARED_SECRET` and admin's `CATALOG_SYNC_SECRET`. Bootstrap PostgreSQL administrator credentials are supplied only to the migration job. Host development uses the existing `compose.host.yaml` infrastructure override, then `npm run dev` in this folder after stopping containerized inventory workers. Never run a host and container copy accidentally against the same development service instance.

## Data flow

```text
Admin database/outbox -> irctc.catalog.v1 -> Inventory consumer
                                           |
                        PostgreSQL transaction: processed_events
                         + latest catalogue + inventory_jobs
                                           |
                         Dated inventory worker transaction
                      train_runs + run_stops + run_coaches
                       + seat_inventory + inventory outbox
                                |                   |
                       Availability API       irctc.inventory.v1
```

The consumer group is **`irctc-inventory-catalog-v1`**, separate from Search. Existing catalogue event names are `train.schedule.published`, `train.schedule.archived`, and station/train metadata/deactivation events, all on `irctc.catalog.v1`; the video names `schedule_created`/`schedule_cancelled` are not our contracts. Drafts never create operating seat inventory. An archived schedule suspends unfinished runs; it does not silently cancel bookings/refund customers. Explicit per-run cancellation is a separate admin operation.

The default rolling window covers origin dates today through 29 days ahead in the origin station's timezone. Configure `INVENTORY_WINDOW_DAYS` (1–90). A bounded lookback includes trains already travelling overnight/multiple days when initializing a fresh service. Timetables up to 30 elapsed days are supported. The window refreshes hourly, and catalogue snapshots synchronize at startup and every five minutes, recovering schedules whose Kafka records have expired.

There is one run per `(scheduleId, originDate)`. Route-stop sequences distinguish revisits to the same station. Boarding times use elapsed travel minutes and IANA timezones, choosing the earlier offset during an ambiguous DST origin clock. The API accepts the **originDate returned by Search**, which may differ from the boarding date for overnight trips. Past runs and cancelled runs are retained. Seat IDs/layouts never reset on event retries or metadata changes. Published schedule structure cannot be changed under the same schedule ID.

## APIs

Public reads through the gateway (no login, global rate limits apply):

```http
GET http://localhost:3000/api/v1/inventory/availability?scheduleId=<schedule-id>&originDate=2026-12-21&fromSequence=1&toSequence=3
GET http://localhost:3000/api/v1/inventory/runs/<run-id>
GET http://localhost:3000/api/v1/inventory/runs/<run-id>/availability?fromSequence=1&toSequence=3&classCode=SL
```

Select an actual published schedule/date from Search; placeholders are not seeded demo data. A pending initialization/catalogue update returns 503 with `Retry-After: 2`. Missing schedules/runs/non-operating dates return 404. Invalid dates, classes, or reversed/nonexistent stop sequences return 400. Unknown query fields are rejected on availability endpoints. `GET /runs/:id` lists ordered stops/coaches but does not expose allocation owners or passenger data.

Availability includes `runId`, schedule/date, run revision/status, exact stops/timestamps, `saleOpen`, `asOf`, and per-class counts:

- `total`: bookable physical seats in the configured class.
- `locked`: distinct seats with an unexpired hold overlapping the requested segment.
- `booked`: distinct seats with a confirmed allocation overlapping that segment.
- `occupied`: the union of those seats, counted once.
- `freeSeats`: physical free seats for that segment.
- `available`: sellable seats; zero if suspended/cancelled or the selected boarding stop has departed.

A seat may be held on A→B and booked on B→C; for A→C it appears in both category counts but only once in `occupied`. Therefore calculate availability as `total - occupied`, never `total - locked - booked`. PostgreSQL's half-open range exclusion constraint rejects overlapping active allocations while permitting adjacent ones. Composite foreign keys prevent attaching another run's seat or nonexistent stop, and triggers reject non-bookable seats/closed runs. Expired holds stop affecting reads immediately; a five-second worker transitions them to EXPIRED and emits a revised event. They must transition before replacement allocations pass the exclusion constraint.

Admin-only cancellation uses the normal current-role ADMIN login cookie:

```http
POST http://localhost:3000/api/v1/inventory/runs/<run-id>/cancel
Content-Type: application/json

{"expectedRevision":1,"reason":"Train cancelled for this operating date"}
```

The gateway checks the current database role through userservice. Missing authentication returns 401; a non-admin returns 403. Stale run revisions or already-departed runs return 409. The transaction changes status, appends an audit record and outbox event, and retains seats/allocations. Cancellation cannot be undone by catalogue replay. Booking/refund follow-up events will be added with the booking workflow.

Import `postman/IRCTC-Inventory.postman_collection.json`; set schedule ID, origin date, stop sequences and run ID from real catalogue/search responses.

## Kafka and recovery

- Input: `irctc.catalog.v1`, existing three partitions.
- Output: **`irctc.inventory.v1`**, three partitions, seven-day retention.
- Invalid input: **`irctc.inventory.dlq.v1`**, three partitions, seven-day retention.

`processed_events` and catalogue/job writes commit together before the input offset. Duplicate IDs are skipped; older revisions are stale; unrelated catalogue entity kinds are recorded as ignored. Embedded schedule snapshots seed station/train metadata without overwriting newer revisions. Inventory jobs retry with backoff capped at 60 seconds, using savepoints so failures cannot leave half-created runs. Catalogue/run initialization writes use a short shared database advisory lock; jobs are durable and safe across worker restarts. This serializes initialization in this foundation; production scale can partition reconciliation while preserving per-run locking.

Malformed input goes to the DLQ with only diagnostic event ID/reason/source offset, without the original payload. The source offset advances only after the DLQ is acknowledged. Database failures are retriable/uncommitted. There is no automatic DLQ replay.

Every initialized run/status change/hold expiry creates a `seat.availability.updated` event with a stable UUID, schema version, `TRAIN_RUN` aggregate/run revision, schedule ID/date/status/reason, and **full-route** class counts. These full-route counts must not be applied to an arbitrary intermediate journey. Events contain no passenger/user information. Outbox publication is ordered per run, requires Kafka acknowledgement, retries with capped backoff, and may resend the same ID after an ambiguous acknowledgement. A downstream Search projection must deduplicate event IDs and reject stale run revisions. That consumer is a later step; current Search timetable documents are unchanged.

`/health` is liveness. `/ready` checks PostgreSQL, consumer membership, successful initial sync and initial job drain. Availability reads fail closed during a pending update for the selected run. Kafka lag can be zero while run-initialization jobs or outbound events remain pending; inspect all three.

```sql
SELECT * FROM train_runs ORDER BY origin_date;
SELECT * FROM inventory_jobs ORDER BY next_attempt_at;
SELECT * FROM processed_events ORDER BY processed_at DESC;
SELECT event_id,run_id,revision,published_at,attempts FROM inventory_outbox_events;
```

Tests use a disposable `irctc_inventory_test_<hex>` database and unique Kafka topics/groups; no emails, account changes, or dummy catalogue entries are created in development databases. The suite covers duplicate/stale events, initialization rollback/recovery, segment overlaps/concurrent allocation constraints, hold expiry, metadata changes, cancellation, rolling dates, outbox acknowledgement ambiguity, Kafka/DLQ/database recovery, snapshot bootstrap, HTTP validation and gateway access. Shared catalogue validation remains covered by the Search calendar/validation suite.

The custom range constraint follows [PostgreSQL's range exclusion pattern](https://www.postgresql.org/docs/current/rangetypes.html#RANGETYPES-CONSTRAINT). Prisma schema generation/migrations follow [Prisma's migration workflow](https://www.prisma.io/docs/orm/v7/prisma-migrate/getting-started); the integrity migration preserves constraints not expressible in Prisma schema syntax.
