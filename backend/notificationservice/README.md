# Notification service

This service consumes Kafka OTP, welcome, booking confirmation and cancellation events and sends emails using Gmail/Nodemailer. PostgreSQL is the source of truth for duplicate tracking. Redis is used only by the one-time import script for old markers.

## Database

`DATABASE_URL` in this service's ignored `.env` points to its own database and role, both named `irctc_notifications` by default. The database runs in the existing PostgreSQL container; userservice's database and tables are separate. The runtime uses a singleton `pg` pool and receives no database bootstrap admin credentials.

`migrations/001_processed_events.sql` creates:

| Column | Purpose |
| --- | --- |
| `event_id` | UUID primary key; duplicate identity |
| `event_type` | OTP/welcome/booking type; unknown for imported legacy markers |
| `status` | `processing`, `sent`, `expired`, or `failed` |
| `attempts` | Number of processing claims, not individual SMTP attempts |
| `lease_owner`, `lease_until` | Worker ownership and recovery deadline |
| `processed_at` | Completion time for sent/expired events |
| `last_error_code` | Sanitized failure category |
| `created_at`, `updated_at` | Audit timestamps |

No email addresses, OTPs, message bodies, or SMTP credentials are stored here. Imported markers use import time as their completion timestamp because Redis did not store the original send time. There is no automatic expiry; retain this history at least as long as your supported replay window.

## Delivery flow

1. Atomically claim the event using its unique ID. `sent`/`expired` events are skipped.
2. Acquire a five-minute PostgreSQL lease. Other workers cannot process an active claim. A failed event or expired lease can be claimed again.
3. Renew ownership before each SMTP attempt and every 30 seconds while processing.
4. Retry SMTP up to three times, with 1s/2s waits. Expired OTPs are recorded as `expired` and skipped.
5. After provider acceptance, persist `sent`. Retry this SQL write up to three times without sending another email in that handler.
6. Commit the Kafka offset after completion, or after acknowledged DLQ publication for a permanent failure.

PostgreSQL outages, busy leases, and failed status writes leave the Kafka offset pending and cause retriable consumer recovery. A status-write failure leaves its processing lease for recovery. The `/ready` endpoint checks PostgreSQL and consumer group readiness.

Delivery remains at least once: Gmail acceptance followed by a worker crash before recording success can still cause a duplicate after recovery. A stable email Message-ID helps tracing but does not guarantee SMTP deduplication. PostgreSQL and Gmail do not share a transaction.

## Start and migrate

For a fresh checkout, configure the root `.env` and service `.env` files, including a dedicated `DATABASE_URL` for notificationservice. Keep existing environment files when upgrading.

For the first upgrade from Redis tracking, stop the old worker before migration so it cannot write new Redis markers while they are being imported:

```powershell
docker compose stop notificationservice
docker compose up -d --build
```

`notificationservice-migrate` creates the dedicated role/database if absent, applies versioned SQL migrations, and imports valid `sent`/`expired` Redis markers once. Only the migration job receives `DATABASE_ADMIN_USER` and `DATABASE_ADMIN_PASSWORD` from root Compose settings. Existing accounts, volumes, Kafka offsets, and Redis keys are preserved. A migration checkpoint prevents repeat imports. Keep the old Redis credentials available for this first import; imported records no longer depend on Redis TTLs.

`notificationservice` waits for migration completion before consuming Kafka. Later normal starts use:

```powershell
docker compose up -d --build
docker compose logs -f notificationservice
```

For an already provisioned database outside Compose, `npm run db:migrate` applies the SQL migrations using this service's `DATABASE_URL`. It does not bootstrap a database or import Redis markers. The migration script also accepts `--bootstrap` and `--import-redis` for controlled setup. In host-run mode use the same `compose.host.yaml` override for Compose migration commands.

## Inspect in pgAdmin

Use the existing PostgreSQL server connection, select database `irctc_notifications`, then run:

```sql
SELECT event_id, event_type, status, attempts, processed_at, lease_until, last_error_code
FROM processed_events
ORDER BY created_at DESC;
```

`sent` means Gmail accepted the email, not that it reached the recipient's inbox. There is no automatic DLQ replay endpoint.

## Tests

Run `npm test` with a separate migrated test database supplied through `DATABASE_URL`. Tests use mocked SMTP and unique event IDs, and clean up their own records. They cover duplicates, concurrent claims, lease renewal/recovery, SQL write retries, lost SQL acknowledgements, database outages, expired OTPs, failure recording, and legacy Redis import. The userservice Kafka pipeline test also uses this store; install dependencies in both services and apply notification SQL migrations to its isolated test database.

Booking emits `booking.confirmed.requested` and `booking.cancelled.requested` on the existing notification topic. Durable Booking jobs resolve the owner’s verified User Service email before publishing. Templates include demo booking ID/PNR, seat labels for confirmation, and payment status. These events use the same PostgreSQL claim/lease/deduplication flow as welcome messages. They do not contain card details or user passwords. See the [workflow guide](../paymentservice/README.md).
