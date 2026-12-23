# Payment Service: local mock and Razorpay Test Mode

Payment Service owns a dedicated PostgreSQL database and runs privately on port **3007**. Use gateway **http://localhost:3000** for all Postman requests. The default `PAYMENT_MODE=MOCK` needs no Razorpay account, keys, bank account, or money. It simulates payment and full refunds locally. No live-payment mode is implemented.

## Start

From the repository root:

```powershell
docker compose up -d --build
docker compose logs -f paymentservice bookingservice notificationservice
```

Compose bootstraps the dedicated Payment database/role, deploys additive Prisma migrations, and creates Kafka topics. Local ignored `backend/paymentservice/.env` contains generated database credentials and matching gateway/payment-event secrets. Keep `PAYMENT_EVENT_SECRET` identical in Booking and Payment, and `GATEWAY_SHARED_SECRET` consistent with the existing stack. `.env.example` contains placeholders, never real credentials. Other checkouts must copy examples and supply their own values. The React frontend supports mock payment and optional Razorpay Test Mode checkout. Live train tracking remains deferred.

## Postman: complete booking

1. Create/publish a future train schedule through Admin. Search/Inventory supplies its dated `runId`, boarding/alighting stop sequences, and class. Register/login through the gateway and retain its access/refresh cookies.
2. As an ADMIN, configure a fare for every class you want to sell. New accounts remain USER until explicitly promoted using the existing `userservice scripts/setRole.js` command. Set `effectiveFrom` to the current UTC time or a future time; quotes use the latest effective rule at booking time.

```http
POST http://localhost:3000/api/v1/bookings/fares
Content-Type: application/json

{
  "classCode": "SL",
  "basePaise": 500,
  "perKmPaise": 100,
  "minimumPaise": 100,
  "taxBasisPoints": 500,
  "effectiveFrom": "<current ISO UTC timestamp>"
}
```

These are example **project fares**, not official IRCTC tariffs. Versions are immutable; create another future rule to change prices. Values are integer paise; 500 basis points means 5% tax. Per passenger: base plus distance charge rounded up to a paise, apply the minimum, then add tax rounded up to a paise. Multiply by passenger count. Booking saves the exact rule ID and quote; later fare changes cannot alter an existing payment. Missing rules cause a clean seat release with `FARE_NOT_CONFIGURED`. `GET /api/v1/bookings/fares` lists the latest 100 versions for an ADMIN.

3. As the passenger, create a booking. Use an actual dated run UUID, not a schedule UUID. Generate a new UUID in Postman's `Idempotency-Key` header for each distinct booking.

```http
POST http://localhost:3000/api/v1/bookings
Content-Type: application/json
Idempotency-Key: <UUID>

{
  "runId": "<dated run UUID>",
  "fromSequence": 1,
  "toSequence": 3,
  "classCode": "SL",
  "passengers": [{"name":"Alex Kumar","age":25,"gender":"OTHER"}]
}
```

4. Poll `GET /api/v1/bookings/<bookingId>`. It moves from `RESERVING` to `AWAITING_PAYMENT`. Booking holds the exact seat intervals, saves the fare, and publishes `payment.requested`. Payment consumes it, creates a mock order, and moves to READY. Poll:

```http
GET http://localhost:3000/api/v1/payments/bookings/<bookingId>
```

5. Once Payment is READY, simulate success before the five-minute hold deadline:

```http
POST http://localhost:3000/api/v1/payments/bookings/<bookingId>/mock
Content-Type: application/json

{"outcome":"success"}
```

Use `{"outcome":"failure"}` on another booking to test rollback. This endpoint is owner-authenticated, accepts only the outcome, exists only in MOCK mode, and is disabled in production. The server controls amount, currency, order, and payment references.

6. Poll the booking until CONFIRMED. The signed payment event causes Inventory confirmation; only then is a unique ten-digit **demo PNR** assigned. Fetch `GET /api/v1/bookings/<bookingId>/ticket` for the owner-only JSON ticket. It includes journey, passenger, seat, and fare details. It is not valid for travel. Confirmation email is queued through Kafka to the owner's verified account email. Email delivery is asynchronous and does not block confirmation.
7. To cancel before departure, fetch the latest booking revision, then:

```http
POST http://localhost:3000/api/v1/bookings/<bookingId>/cancel
Content-Type: application/json

{"expectedRevision": <latest revision>}
```

A paid booking follows `COMPENSATING -> REFUND_PENDING -> CANCELLED`: seats are released, Payment processes a full mock refund, then Booking receives the signed refund acknowledgement and queues the cancellation email. Unpaid failures/timeouts release the hold without a refund. No cancellation fees or official railway refund policy are implemented.

Import [IRCTC-Payment.postman_collection.json](postman/IRCTC-Payment.postman_collection.json), plus the Booking/Admin collections. Use one hostname consistently so cookie paths match. POST success is asynchronous; GET current state rather than expecting every service to finish in one response.

## Saga and Kafka

```text
Postman -> Gateway -> Booking -> Inventory: hold interval seats
                       |
                       +-> Kafka payment.requested -> Payment
                                                       |
Postman -> Gateway -> Payment mock success              |
                                                       v
Booking <- Kafka payment.succeeded <--------------------+
  |
  +-> Inventory: confirm -> demo PNR -> notification job
  |                                      |
  |                  verified contact <- User Service
  |                                      |
  |                           Kafka -> Notification -> email
  |
  + cancellation/failure -> Inventory: release
                           paid: Kafka refund request -> Payment
                                 Booking <- refund acknowledgement
```

| Topic | Direction |
|---|---|
| `irctc.payments.commands.v1` | Booking -> Payment (request/cancel/refund) |
| `irctc.payments.events.v1` | Payment -> Booking (succeeded/failed/refunded) |
| `irctc.payments.dlq.v1` | Invalid Payment commands: diagnostic event ID/code/offset only |
| `irctc.booking.dlq.v1` | Invalid Booking input events |
| `irctc.notifications.v1` | OTP, welcome, booking confirmation/cancellation -> Notification |
| `irctc.inventory.v1` | Inventory -> Search availability and Booking run cancellation |

Payment consumer group is `irctc-payments-v1`. Payment's `payments`, `payment_inbox`, and `payment_outbox` tables hold durable state, command/callback/webhook deduplication, and outgoing events. Consumers advance offsets after database commit. Outbox publication retries broker failures; duplicate delivery is expected and handled. Booking retains its own processed-event records and saga transitions. Notification retains its PostgreSQL delivery leases. Kafka UI: http://localhost:8082. pgAdmin: http://localhost:8081.

Database idempotency does not make external SMTP delivery exactly once. A crash after SMTP acceptance but before durable status can still duplicate an email. A stable message ID and retried status persistence reduce this window.

## Pause or resume one refund

An operator can pause automatic refund requests for a specific booking without stopping Payment Service or releasing/claiming seats again:

```powershell
docker compose exec paymentservice node scripts/controlRefund.js pause <booking-UUID>
docker compose exec paymentservice node scripts/controlRefund.js resume <booking-UUID>
```

The booking must already have a pending refund. Payment stores `REFUND_PAUSED`, keeps the captured payment and original refund command, and excludes it from the worker. The owner's booking page shows “Refund paused” and stops automatic polling; Refresh checks the current state after an operator resumes it. Other refunds continue normally. This operator script is not exposed through a public HTTP route.

A pause does not cancel a refund already accepted by Razorpay. An in-flight response still saves its refund ID; a verified `processed` result still records the completed refund. Pending in-flight results retain the paused state until resumed. Duplicate checkout callbacks and webhooks cannot unpause the operation. Resuming reuses the original provider idempotency key and any stored refund ID.

## Optional actual Razorpay Test Mode

MOCK is enough for the local workflow. To exercise Razorpay's own sandbox, use your legitimate developer account and **Test Mode** credentials, not fabricated identity/KYC details. Put these only in the ignored Payment `.env`:

```dotenv
PAYMENT_MODE=RAZORPAY_TEST
RAZORPAY_KEY_ID=rzp_test_...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
```

Use a separate empty Payment database for sandbox testing, or finish all existing mock attempts before switching databases. Persisted attempts retain their original payment mode; a mock worker cannot refund or simulate payment for a Test Mode attempt. Restart Payment. Its GET response supplies the public test key and order ID to the React Razorpay Checkout client. No frontend environment secret is required. Do not paste secret keys into Postman request bodies or this repository.

### Checkout callback verification

The frontend's Checkout success handler sends Razorpay's three returned fields to the authenticated owner endpoint through the gateway:

```http
POST http://localhost:3000/api/v1/payments/bookings/<bookingId>/verify
Content-Type: application/json

{
  "razorpay_order_id": "order_<returned order ID>",
  "razorpay_payment_id": "pay_<returned payment ID>",
  "razorpay_signature": "<returned 64-character signature>"
}
```

Retain the owner's gateway cookies. This endpoint is disabled in MOCK mode. It rejects other owners, an order different from the stored booking order, extra fields such as a client amount, and invalid signatures. It verifies the signature with the **server-stored order ID** and `RAZORPAY_KEY_SECRET`, then fetches the payment from Razorpay and checks payment ID, order, amount, currency, and captured state. The frontend never supplies a trusted payment status or updates the booking to CONFIRMED.

`200 {"data":{"verified":true,"status":"PAID"}}` means the captured payment has been recorded. The booking still confirms asynchronously after Inventory confirms the seats. `202` with `verified:false` means capture is pending: no success event has been emitted, and the same callback can be retried after capture. The webhook can also finish it. A provider outage leaves the payment unchanged and returns a retryable error. The UI keeps polling booking state if callback verification fails or is pending; it does not automatically retry the callback. A previously verified matching payment remains safe to acknowledge if a later provider lookup is unavailable. Existing refund states are preserved.

### Webhook and duplicate handling

Configure Razorpay test webhooks `payment.captured` and `order.paid` to your reachable HTTPS gateway URL + `/api/v1/payments/webhooks/razorpay` (localhost is not reachable by Razorpay). Gateway preserves raw JSON bytes and signature/event-ID headers. Payment checks HMAC over the raw body, fetches the authoritative provider payment, verifies amount/currency/order, and emits success only for a captured payment. Authorized-only payments do not confirm tickets. Duplicate webhook IDs commit atomically with the result/outbox. Return 2xx only after processing; transient failures permit provider retries.

Callback signatures use the API key secret; webhook signatures use the separate webhook secret. Both paths call the same capture handler and take `FOR UPDATE` on the same PostgreSQL payment row. The PAID change, delivery receipt, and unique `<attemptId>:payment.succeeded` outbox entry commit in one transaction. Callback first, webhook first, simultaneous delivery, and retries all produce one durable success event. A failure to write the outbox rolls back the payment change too. Kafka publication remains at least once; Booking's processed-event records prevent repeated delivery from confirming twice or generating another PNR. No new database migration is needed.

Refund calls reuse the Booking refund command UUID as Razorpay's `X-Refund-Idempotency` key. A refund is acknowledged only for a matching amount/payment and processed status. An ambiguous create-order timeout is **not retried blindly**: Payment enters `RECONCILIATION_REQUIRED`. Inspect the provider order for the attempt receipt, then as ADMIN call:

```http
POST /api/v1/payments/admin/reconcile
{"attemptId":"<attempt UUID>","orderId":"order_<provider order>"}
```

The service fetches the order and checks receipt, booking notes, amount, and currency before binding it. A late captured payment after cancellation triggers a refund, never restores released seats. Genuine Razorpay Test Mode interoperability still requires your keys, reachable webhook, and checkout/provider testing. Local tests use fake provider responses; no live charge has been made.

## Automated tests

Start loopback development infrastructure with the existing override, install dependencies in each required service, then run:

```powershell
docker compose -f compose.yaml -f compose.host.yaml up -d postgres redis kafka
cd backend/paymentservice
node scripts/testWorkflow.js
```

The runner creates fresh randomly named PostgreSQL databases for each suite, applies migrations, and removes only those databases. Real Kafka tests create and remove unique topics/groups. Existing users/catalogue/development bookings are not deleted. Coverage includes segment holds, payment success/failure, timeouts/late capture, compensation/refund, request ownership, PNR/ticket access, persisted fares, raw webhooks, callback signature/evidence checks, simultaneous callback/webhook delivery, transactional outbox rollback, ambiguous provider responses, Kafka round trips, and stubbed email delivery. No real email or provider payment is sent by these tests. Return to root and use `docker compose up -d` to restore the private default network/ports after host testing.

Provider references: [Checkout signature verification](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/), [Razorpay webhooks](https://razorpay.com/docs/webhooks/) and [normal refund idempotency](https://github.com/razorpay/markdown-docs/blob/master/api/refunds/normal-refunds-idempotent.md).
