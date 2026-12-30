# Architecture

![System architecture: one gateway, seven services, one database per service](architecture.svg)

## The idea in four sentences

1. The browser talks only to the **API gateway**, which checks the login and forwards the request.
2. Each of the seven **services** does one job and owns its own PostgreSQL database.
3. A service calls another one over **HTTP** when it needs the answer now.
4. It sends a **Kafka** event when the work can happen a little later.

## Services

| Service | Port | Its job | Start reading here |
| --- | --- | --- | --- |
| API gateway | 3000 | Rate limits, login and admin checks, forwarding | [app.js](../backend/apigateway/app.js) |
| User | 3001 | Signup, login, Google sign-in, profiles | [auth.controller.js](../backend/userservice/controllers/auth.controller.js) |
| Notification | 3002 | Sends emails | [consumers/notifications.js](../backend/notificationservice/consumers/notifications.js) |
| Admin | 3003 | Stations, trains, routes, timetables | [services/catalog.js](../backend/adminservice/services/catalog.js) |
| Search | 3004 | Finds stations and trains | [services/search.js](../backend/searchservice/services/search.js) |
| Inventory | 3005 | Every seat on every date | [services/holds.js](../backend/inventoryservice/services/holds.js) |
| Booking | 3006 | Takes a booking from start to finish | [services/saga.js](../backend/bookingservice/services/saga.js) |
| Payment | 3007 | Payments and refunds | [services/payments.js](../backend/paymentservice/services/payments.js) |

Only the gateway, the website and the local admin tools have ports open on your computer. The services and databases are reachable only inside Docker.

## Booking a ticket

![Booking flow: seven steps, the booking status after each, and how failures are undone](booking-flow.svg)

All booking states and how they change:

```mermaid
stateDiagram-v2
    [*] --> RESERVING
    RESERVING --> AWAITING_PAYMENT: seats held
    AWAITING_PAYMENT --> CONFIRMING: payment succeeded
    CONFIRMING --> CONFIRMED: seats confirmed
    RESERVING --> COMPENSATING: seats taken, no fare or cancelled
    AWAITING_PAYMENT --> COMPENSATING: payment failed, too late or cancelled
    CONFIRMING --> COMPENSATING: seats not confirmed or cancelled
    CONFIRMED --> COMPENSATING: cancelled
    COMPENSATING --> REFUND_PENDING: seats released, money was paid
    COMPENSATING --> CANCELLED: seats released, nothing paid
    COMPENSATING --> FAILED: never reached payment
    REFUND_PENDING --> CANCELLED: refunded
```

## Patterns used, and why

| Problem | Solution | Code |
| --- | --- | --- |
| Two people choose the same seat | A quick check refuses seats that are already taken, a lock per train makes the other requests take turns, and a database rule refuses overlapping bookings | [holds.js](../backend/inventoryservice/services/holds.js) |
| A booking spans three databases, so one transaction cannot cover it | **Saga:** small saved steps, each with a way to undo it | [saga.js](../backend/bookingservice/services/saga.js) |
| The service crashes after saving but before sending its event | **Outbox:** save the event in the same transaction and send it afterwards | [publisher.js](../backend/bookingservice/services/publisher.js) |
| Kafka delivers the same event twice | **Idempotent consumer:** remember event IDs and skip repeats | [events.js](../backend/bookingservice/services/events.js) |
| The user clicks "Book" twice | **Idempotency key:** the same key returns the same booking | [bookings.js](../backend/bookingservice/services/bookings.js) |
| A broken message blocks the queue | **Dead-letter topic:** move it aside and continue | [kafkaConsumer.js](../backend/shared/kafkaConsumer.js) |
| A service is down and requests pile up | **Circuit breaker:** fail fast, then try again later | [userServiceProxy.js](../backend/apigateway/services/userServiceProxy.js) |
| Someone fakes a "payment succeeded" event | **Signed events:** checked with a secret key | [paymentContract.js](../backend/shared/paymentContract.js) |
| Search must be fast, but seats must be exact | Search keeps a **copy** of seat counts; Inventory decides when booking | [inventoryProjection.js](../backend/searchservice/services/inventoryProjection.js) |

## Known limits

- **People booking the same train take turns.** Each train run has its own lock, so different trains do not wait for each other, but one train handles about 50 new holds per second on a laptop. A very busy train would need a waiting queue in front. A timetable update briefly pauses new holds on all trains.
- **Seat counts in search can be slightly old.** The exact check happens when the seats are held.
- **One copy of each database, Kafka and Elasticsearch.** That is fine for a demo. Production would need replicas, backups, HTTPS and monitoring.
- **Payments are for testing only:** a demo payment, or Razorpay Test Mode.
