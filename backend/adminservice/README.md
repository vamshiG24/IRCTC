# Admin service: database models

This service implements the 12 catalogue models, admin HTTP APIs, gateway role authorization, audit history, and a transactional Kafka outbox publisher. Read the [API and Postman guide](API.md) for endpoints, role setup, examples, and Kafka behavior. The service runs on private port 3003 behind gateway port 3000.

The service owns database and role `irctc_admin` in the existing PostgreSQL container. Its ignored `.env` contains its own `DATABASE_URL`; it does not share userservice or notificationservice tables. `config/prisma.js` exports a Prisma Client singleton with the PostgreSQL adapter.

## Models and ownership

| Prisma model | PostgreSQL table | Purpose |
| --- | --- | --- |
| `Station` | `stations` | Unique station code, name, city/state, timezone, active flag |
| `Train` | `trains` | Unique train number, name, type, active/inactive status |
| `Route` | `routes` | A version of an ordered path, identified by route code and version |
| `RouteStop` | `route_stops` | Station occurrence, sequence, cumulative distance in integer metres |
| `TrainSchedule` | `train_schedules` | Train + route + composition + operating weekdays and date range |
| `TrainStopTiming` | `train_stop_timings` | Arrival/departure offsets for each scheduled route stop |
| `CoachType` | `coach_types` | Versioned layout and travel class |
| `CoachSeatTemplate` | `coach_seat_templates` | Physical seat/berth identifiers and types, with a bookable flag |
| `TrainComposition` | `train_compositions` | A version of a train's coach arrangement |
| `TrainCompositionCoach` | `train_composition_coaches` | Coach code and position referencing a specific coach-layout version |
| `AdminOutboxEvent` | `admin_outbox_events` | Kafka event identity, entity revision, payload, publication/retry metadata |
| `AdminAuditLog` | `admin_audit_logs` | Append-only actor/action/change history |

Admin owns definitions. Search will build Elasticsearch documents from published catalogue events. Inventory will own dated train runs, seat holds/allocations/availability, and live running status. Actual capacity is derived from coach/seat definitions; available-seat counters are not stored in admin. Consumers must retain the referenced published configuration or a snapshot for each dated journey.

Accounts/roles remain in userservice. Audit actor IDs are UUID references without cross-service database foreign keys. There is no separate admin-account table. Admin publishes events to `irctc.catalog.v1`; it does not consume events, so it does not need its own consumer `processed_events` table.

## Version and publication rules

Routes, schedules, coach layouts, and compositions start as `DRAFT`. Populate their children, then set status to `PUBLISHED`. Their configuration and child rows become immutable. `ARCHIVED` preserves the historical version. To change published configuration, create a new version with a new ID; archive and replace schedules as needed to cover the intended operating periods. References to historical versions remain valid.

`version`/`layoutVersion` identifies an immutable configuration. `revision` tracks changes to one entity, including publication/archive status. PostgreSQL increments revisions on meaningful parent updates. The API explicitly advances the parent revision for child-only changes; arbitrary revision overrides are ignored. Mutation handlers use the returned revision as the outbox `entityVersion`. Outbox rows are unique per entity type/ID/revision; publishers retry the same event ID.

Publication checks enforce:

- Routes have at least two consecutive stops starting at sequence 1, beginning at distance zero with nondecreasing distances. A station may appear multiple times; sequence identifies its occurrence.
- Coach layouts have bookable seat definitions. Coach codes, positions, and seat numbers have the appropriate per-parent uniqueness.
- Compositions have consecutive coach positions and reference published layouts.
- Schedules reference an active train and published route/composition. Composite foreign keys guarantee the composition belongs to the same train and all timings belong to the selected route.
- Every route stop has a timing. The origin has no arrival and departure offset zero; the destination has an arrival and no departure. Intermediate times are chronological.
- Published schedules for the same train cannot operate on the same origin-departure date. The check accounts for weekday/date intersections and serializes competing publications using the train row lock.
- Station timezones, positive versions, nonnegative distances/offsets, weekday sets, date ranges, and JSON event/audit objects are validated.
- Published/archived versions cannot be hard-deleted, and referenced stations/trains cannot be deleted. Audit rows cannot be edited or deleted.

Child writes lock their parent so publication cannot race with editing its stops, timings, seats, or coaches. Check constraints and triggers live in the SQL integrity migration because Prisma's schema language cannot express them. Apply the checked-in migrations rather than replacing them with `db push`.

## Time and journey dates

`originDepartureTime` is a PostgreSQL `TIME` in the origin station's timezone. Prisma represents it as a JavaScript `Date`; use a neutral UTC date such as `1970-01-01T23:30:00Z` when writing a clock value. `validFrom`/`validUntil` are dates; the end date is inclusive, and null means no end date.

`runningDays` refers to the origin departure day. Stop offsets are elapsed minutes after that departure and support midnight crossings and multi-day travel. Departure at 23:30 plus arrival offset 90 means 01:00 the following day. Search must account for boarding-stop day offsets; inventory's dated run is anchored to the origin departure date.

Prisma service-class enum names map to railway codes in PostgreSQL: `SLEEPER` -> `SL`, `AC_3_TIER` -> `3A`, `AC_2_TIER` -> `2A`, `AC_FIRST_CLASS` -> `1A`, `AC_CHAIR_CAR` -> `CC`, `SECOND_SITTING` -> `2S`, `EXECUTIVE_CHAIR_CAR` -> `EC`, and `AC_3_TIER_ECONOMY` -> `3E`.

## Migrate and inspect

From the repository root:

```powershell
docker compose up -d --build adminservice-migrate
docker compose logs adminservice-migrate
```

The one-shot job receives bootstrap credentials from root Compose settings, creates the dedicated database/role if absent, then runs `prisma migrate deploy`. Its database is on the private `data` network. Bootstrap credentials are not stored in the service `.env` or image. Existing roles/passwords and databases are preserved; changing an environment password does not automatically rotate an existing PostgreSQL password.

A normal `docker compose up -d --build` also runs this migration job. Do not overwrite existing `.env` files when restarting. For another checkout, copy `.env.example`, choose a dedicated database password, and configure the root Compose environment.

In pgAdmin use the existing PostgreSQL server connection and select database `irctc_admin`:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
ORDER BY table_name;
```

There are 12 application tables plus Prisma's `_prisma_migrations` history table. No dummy trains/stations or admin accounts are seeded.

Host development uses the existing `compose.host.yaml` workflow to expose PostgreSQL on loopback. In `backend/adminservice`:

```powershell
npm ci
npm run prisma:generate
npm run prisma:validate
npm run db:migrate
```

`db:migrate` expects an already provisioned database. `db:setup -- --bootstrap` additionally provisions a database when bootstrap credentials are explicitly supplied; Compose handles those for the default workflow.

## Tests

`npm test` requires a disposable, migrated database named `irctc_admin_test_<hex>` through `DATABASE_URL`. The test guard refuses the development database. Drop the test database after the run; competing-publication tests intentionally commit fixtures within that disposable database. Other model fixtures are rolled back. API tests also require userservice/gateway dependencies, user and notification SQL migrations in the isolated test database, Redis, and Kafka. They clean up their own Redis keys and disposable Kafka topics/groups.

The integration tests cover all 12 model relationships, repeated stations, overnight timing, composite foreign keys, uniqueness, invalid inputs, publication completeness, immutability, weekday/date overlap boundaries, competing publications, entity revisions, audit protection, and atomic catalogue/outbox/audit rollback. No test publishes Kafka events or sends email.
