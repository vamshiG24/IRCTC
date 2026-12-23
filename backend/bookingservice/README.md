# Booking Service

Booking runs privately on port **3006**, behind gateway **3000**, with its own PostgreSQL database/role. It owns the booking saga, passenger/journey/fare snapshots, demo PNRs, and notification jobs. Payment now supports local mock payments and Razorpay Test Mode; use the [complete workflow guide](../paymentservice/README.md) and [Booking Postman collection](postman/IRCTC-Booking.postman_collection.json).

## APIs through gateway

| Method | Path | Access |
|---|---|---|
| POST | `/api/v1/bookings` | Logged-in user; `Idempotency-Key` UUID |
| GET | `/api/v1/bookings` | Owner's paginated bookings |
| GET | `/api/v1/bookings/:id` | Owner only |
| GET | `/api/v1/bookings/:id/ticket` | Owner; confirmed demo ticket only |
| POST | `/api/v1/bookings/:id/cancel` | Owner; `{expectedRevision}`; before departure |
| GET / POST | `/api/v1/bookings/fares` | Current database ADMIN role checked by gateway |

Booking creation accepts dated `runId`, `fromSequence`, `toSequence`, `classCode`, and 1–6 passengers `{name,age,gender}`. The gateway supplies verified ownership. Amounts, user IDs, and payment-success claims from clients are rejected. Repeated owner/key/body returns the same booking; a changed body under the same key returns 409. POST creation/cancellation returns 202; poll GET for progress. Unknown/other-owner IDs return 404.

## Saga

### Selecting exact seats

Get the current map from `GET /api/v1/inventory/seat-map?scheduleId=...&originDate=YYYY-MM-DD&fromSequence=1&toSequence=3&classCode=SL`. Send optional `requestedSeatIds: ["seat-uuid-for-passenger-1", "seat-uuid-for-passenger-2"]` with the existing booking body. The list must have one unique UUID per passenger, in passenger order. The selection is stored in `bookings.requested_seat_ids`, included in request idempotency, and passed through saga retries to Inventory. Existing clients that omit it retain automatic assignment.

Inventory accepts only bookable seats in the requested run/class with no active overlapping allocation. It holds the entire group or rejects it with `SELECTED_SEATS_UNAVAILABLE`; it never silently replaces selected seats. The saga verifies the returned seat IDs and passenger order. A rejected selection is compensated without requesting payment. The migration adds the UUID array with an empty default, preserving existing bookings. Apply migrations before starting the updated Booking Service.

Run the focused integration suite with `node scripts/testSeatSelection.js` when PostgreSQL is available on loopback, or from the repository root without publishing database ports:

```powershell
docker run --rm --network irctc_data --mount type=bind,source="${PWD}",target=/workspace,readonly --workdir /workspace/backend/bookingservice -e SEAT_TEST_HOST=postgres node:22-bookworm-slim node scripts/testSeatSelection.js
```

This uses the local root `.env` PostgreSQL credentials, creates randomly named `irctc_booking_test_<hex>` and `irctc_inventory_test_<hex>` databases, applies their SQL migrations, runs real PostgreSQL selection/concurrency/expiry/saga/HTTP checks, and removes only those test databases. Generate both services' Prisma clients first after changing schemas. It does not send Kafka events, notifications or payments.

```text
RESERVING -> AWAITING_PAYMENT -> CONFIRMING -> CONFIRMED + demo PNR
    |                |              |            |
    +----------------+--------------+------------+
                      v
                COMPENSATING -> Inventory release acknowledgement
                      |
         unpaid: CANCELLED / FAILED
         paid:   REFUND_PENDING -> signed refund acknowledgement -> CANCELLED
```

Saga state and retries live in PostgreSQL, not process memory. Workers use `FOR UPDATE SKIP LOCKED` and savepoints. Compensation intent is committed before release is attempted. Inventory HTTP failures retry with capped backoff and a circuit breaker. Original booking ID and deadline identify retried holds; lost responses cannot create another reservation or extend expiry. Payment commands commit with transitions in the outbox. Signed Payment events must match booking, attempt, command, amount/currency, and payment reference. Run cancellation events from Inventory start compensation. Late payment after cancellation is refunded; it cannot restore released seats. Refund status remains pending until matching provider acknowledgement.

Inventory owns final seat availability. Private hold/create/confirm/release routes use a separate timing-safe `X-Booking-Service-Key`. Reservation and allocation range checks use `[fromSequence,toSequence)`, allowing adjacent trips on the same seat. PostgreSQL row/advisory locks and the GiST range exclusion constraint prevent overlapping allocations. All passengers are held atomically or none. The expiry worker and Inventory availability outbox update Search's cached counts. No database transaction remains open while a passenger makes payment.

Fares are immutable, admin-created database versions, quoted from trusted Inventory distance and saved with the booking. No official IRCTC tariff is claimed. Missing class fares roll back the hold. PNR uses a unique ten-digit database sequence and is assigned only after Inventory confirms; the JSON ticket is a demo artifact, not valid for travel.

Confirmation/cancellation transitions create durable notification jobs. A retrying worker fetches the owner's verified email from the private User Service contact endpoint, then commits one notification outbox event. The existing Notification Service consumes it and sends email. Account/contact downtime does not roll back a valid booking. Booking outbox records preserve per-booking event order; all consumers must tolerate duplicate deliveries.

## Database and configuration

Six application tables: `bookings`, `booking_outbox_events`, `booking_transitions`, `processed_events`, `fare_rules`, `booking_notification_jobs`; plus Prisma migration history and the PNR sequence. Additive migration jobs preserve existing data. Runtime database credentials belong only to this service; administrator bootstrap credentials are provided only to migration jobs.

Set ignored `.env` from its example. `BOOKING_INVENTORY_SECRET` matches Inventory; `PAYMENT_EVENT_SECRET` matches Payment; gateway key matches the existing stack. Compose supplies private hostnames. The gateway verifies JWT/session once; Booking checks trusted identity and row ownership.

Topics: `irctc.payments.commands.v1`, `irctc.payments.events.v1`, `irctc.inventory.v1`, `irctc.notifications.v1`, `irctc.booking.dlq.v1`. Booking consumer group: `irctc-booking-saga-v1`. Outbox retries retain stable IDs. Processed event IDs commit atomically with transitions before Kafka offsets advance. Invalid events go to DLQ with diagnostic IDs/codes/offsets; database errors remain retriable. No automatic DLQ replay is provided.

See the Payment guide for Postman bodies, fare configuration, optional Razorpay sandbox keys/webhook, test runner, and operational limitations. Frontend and live tracking remain on hold.
