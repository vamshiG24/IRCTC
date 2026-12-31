# Architecture

![System architecture: one gateway, seven services, one database per service](architecture.svg)

The full picture, with every connection, is in the [README](../README.md#architecture-overview).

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

### Who owns which database

All seven databases are on one PostgreSQL server, but a service can use only its own.

| Database | Main tables |
| --- | --- |
| `irctc_users` | users, welcome email outbox, accounts waiting for booking cancellation |
| `irctc_notifications` | emails already handled |
| `irctc_admin` | stations, trains, routes, stops, schedules, coach types, compositions, outbox, audit log |
| `irctc_search` | copies of the timetable and seat counts, indexing jobs, handled events |
| `irctc_inventory` | train runs, coaches, seats, holds, seat allocations, outbox, audit log |
| `irctc_booking` | bookings, state changes, fares, outbox, email jobs, handled events |
| `irctc_payments` | payments, inbox (handled commands), outbox |

## Kafka: who sends what to whom

There are five main topics. Every topic has 3 partitions. Events with the same key go to the same partition, so they stay in order.

```mermaid
flowchart LR
    U["User"]
    B["Booking"]
    P["Payment"]
    A["Admin"]
    I["Inventory"]

    T1{{"irctc.notifications.v1"}}
    T2{{"irctc.payments.commands.v1"}}
    T3{{"irctc.payments.events.v1"}}
    T4{{"irctc.catalog.v1"}}
    T5{{"irctc.inventory.v1"}}

    U -->|OTP and welcome emails| T1
    B -->|booking confirmed or cancelled emails| T1
    B -->|payment, cancel and refund requests| T2
    P -->|payment succeeded, failed or refunded| T3
    A -->|station, train, route and timetable changes| T4
    I -->|new seat counts, cancelled trains| T5

    G1["Notification<br/>group: irctc-email-notifications-v1"]
    G2["Payment<br/>group: irctc-payments-v1"]
    G3["Booking<br/>group: irctc-booking-saga-v1"]
    G4["Inventory<br/>group: irctc-inventory-catalog-v1"]
    G5["Search<br/>group: irctc-search-catalog-v1"]
    G6["Search<br/>group: irctc-search-inventory-v1"]

    T1 --> G1
    T2 --> G2
    T3 --> G3
    T5 --> G3
    T4 --> G4
    T4 --> G5
    T5 --> G6

    D1[/"irctc.notifications.dlq.v1"/]
    D2[/"irctc.payments.dlq.v1"/]
    D3[/"irctc.booking.dlq.v1"/]
    D4[/"irctc.inventory.dlq.v1"/]
    D5[/"irctc.search.dlq.v1"/]
    D6[/"irctc.search.inventory.dlq.v1"/]

    G1 -.->|broken message| D1
    G2 -.->|broken message| D2
    G3 -.->|broken message| D3
    G4 -.->|broken message| D4
    G5 -.->|broken message| D5
    G6 -.->|broken message| D6

    classDef service fill:#1f2937,stroke:#9ca3af,color:#ffffff
    classDef topic fill:#b45309,stroke:#fcd34d,color:#ffffff
    classDef dlq fill:#7f1d1d,stroke:#fca5a5,color:#ffffff
    class U,B,P,A,I,G1,G2,G3,G4,G5,G6 service
    class T1,T2,T3,T4,T5 topic
    class D1,D2,D3,D4,D5,D6 dlq
```

| Topic | Message key | Events |
| --- | --- | --- |
| `irctc.notifications.v1` | Hash of the email address | `signup.otp.requested`, `user.welcome.requested`, `booking.confirmed.requested`, `booking.cancelled.requested` |
| `irctc.payments.commands.v1` | Booking ID | `payment.requested`, `payment.cancel.requested`, `payment.refund.requested` |
| `irctc.payments.events.v1` | Booking ID | `payment.succeeded`, `payment.failed`, `payment.refunded` |
| `irctc.catalog.v1` | Type and ID, such as `TRAIN:<id>` | `station.*`, `train.*`, `route.*`, `coach.type.*`, `train.composition.*`, `train.schedule.*` |
| `irctc.inventory.v1` | Train run ID | `seat.availability.updated` |

How a message is kept safe, from sender to receiver:

```mermaid
flowchart TB
    Change["Change the data and save the event<br/>in one database transaction"] --> Outbox[("Outbox table")]
    Outbox -->|every second| Publisher["Publisher"]
    Publisher -->|waits until Kafka has stored it| Topic{{"Kafka topic"}}
    Topic --> Consumer["Consumer"]
    Consumer --> Seen{"Event ID<br/>seen before?"}
    Seen -->|yes| Commit["Commit the offset"]
    Seen -->|no| Work["Do the work and save the event ID<br/>in one transaction"]
    Work -->|saved| Commit
    Work -->|database is down| Retry["Do not commit:<br/>Kafka sends it again"]
    Work -->|message is broken| Dead[/"Dead-letter topic"/]
    Dead --> Commit
```

An email cannot be part of a database transaction, so the Notification service claims the event in its database first, then sends the email.

One-time codes are the exception to the outbox. They are sent to Kafka straight away, encrypted, because they expire in five minutes.

## Redis: what is stored

Only the gateway and the User service use Redis. If Redis is down, the gateway refuses requests, because it cannot check logins.

```mermaid
flowchart LR
    Gateway["API Gateway"]
    User["User service"]

    subgraph Redis["Redis"]
        Limit[("Rate limit counters<br/>120 requests a minute per address,<br/>30 login requests per 15 minutes")]
        Session[("Sessions<br/>user ID and refresh token hash, 7 days")]
        List[("List of a user's sessions<br/>for 'log out everywhere', 7 days")]
        Code[("One-time codes<br/>HMAC only, 5 minutes, 5 tries")]
        Cooldown[("Resend cooldown<br/>60 seconds")]
        Profile[("Profile cache<br/>12 hours")]
        Challenge[("Google sign-in challenge<br/>5 minutes, used once")]
        UserLimit[("Limits for each login action<br/>15 minutes")]
    end

    Gateway -->|count every request| Limit
    Gateway -->|is this login still active?| Session
    User -->|create, renew, delete| Session
    User --> List
    User --> Code
    User --> Cooldown
    User -->|read first, then PostgreSQL| Profile
    User --> Challenge
    User --> UserLimit

    classDef service fill:#1f2937,stroke:#9ca3af,color:#ffffff
    classDef store fill:#166534,stroke:#86efac,color:#ffffff
    class Gateway,User service
    class Limit,Session,List,Code,Cooldown,Profile,Challenge,UserLimit store
```

| Key | Why Redis |
| --- | --- |
| `apigateway:rate-limit:*` | All gateway processes must share one count |
| `userservice:session:<id>` | Checked on every signed-in request, so it must be fast. Deleting it logs the user out at once |
| `userservice:user-sessions:<id>` | Finds all sessions of one user |
| `userservice:signup-otp:*`, `userservice:reset-otp:*` | Expire by themselves. A Lua script checks the code and counts tries in one step |
| `userservice:profile:<id>` | Saves a database read. It is deleted when the profile changes |
| `userservice:google-challenge:<id>` | Stops an old Google login from being used again |
| `userservice:rate-limit:*` | Slows down password guessing |

Seat holds are **not** in Redis. They are in PostgreSQL, so that a transaction, a lock and a database rule can protect them.

## Direct calls between services

A service calls another one directly only when it needs the answer now. These addresses start with `/internal`, which the gateway never forwards, and every call carries a secret key.

```mermaid
flowchart LR
    Gateway["API Gateway"]
    Booking["Booking"]
    Inventory["Inventory"]
    User["User"]
    Search["Search"]
    Admin["Admin"]

    Gateway -->|is this user an admin?| User
    Booking -->|hold, confirm or release seats| Inventory
    Booking -->|email address for a ticket| User
    User -->|account deleted: cancel its bookings| Booking
    Inventory -->|copy the timetable every 5 minutes| Admin
    Search -->|copy the timetable every 5 minutes| Admin
    Search -->|copy the seat counts every 5 minutes| Inventory

    classDef service fill:#1f2937,stroke:#9ca3af,color:#ffffff
    class Gateway,Booking,Inventory,User,Search,Admin service
```

The copies every 5 minutes repair anything that Kafka events missed.

## A request through the gateway

```mermaid
flowchart TB
    Start(["Request from the browser"]) --> Clean["Remove fake identity headers,<br/>add a request ID"]
    Clean --> Origin{"From our website?"}
    Origin -->|no| R403(["403"])
    Origin -->|yes| Up{"Redis working?"}
    Up -->|no| R503(["503"])
    Up -->|yes| Rate{"Under the rate limit?<br/>(Redis)"}
    Rate -->|no| R429(["429"])
    Rate -->|yes| Route{"What kind of address?"}
    Route -->|unknown| R404(["404"])
    Route -->|public: search, login, payment webhook| Breaker
    Route -->|signed-in or admin| Token{"Access token valid?<br/>(JWT, 15 minutes)"}
    Token -->|no| R401(["401"])
    Token -->|yes| Active{"Session still in Redis?"}
    Active -->|no| R401
    Active -->|yes| Role{"Admin address?"}
    Role -->|no| Breaker
    Role -->|yes: ask the User service| IsAdmin{"Is an admin?"}
    IsAdmin -->|no| R403b(["403"])
    IsAdmin -->|yes| Breaker{"Circuit breaker<br/>closed?"}
    Breaker -->|no, service is failing| R503b(["503 at once"])
    Breaker -->|yes| Forward(["Forward with the gateway key<br/>and the user ID"])
```

## Booking a ticket

![Booking flow: seven steps, the booking status after each, and how failures are undone](booking-flow.svg)

The same booking, showing every service, topic and database change:

```mermaid
sequenceDiagram
    autonumber
    actor Person as Customer
    participant G as Gateway
    participant B as Booking
    participant I as Inventory
    participant K as Kafka
    participant P as Payment
    participant R as Razorpay (test)
    participant N as Notification

    Person->>G: Book seats, with an idempotency key
    G->>B: Forward with the user ID
    B->>B: Save the booking as RESERVING
    B-->>Person: Accepted, the page keeps checking

    Note over B,I: The saga worker runs every second
    B->>I: Hold the seats (HTTP)
    I->>I: Seat taken? Lock the train, hold for 5 minutes
    I-->>B: HELD
    B->>B: Work out the fare, AWAITING_PAYMENT
    B->>K: payment.requested
    K->>P: payment.requested
    P->>R: Create the order
    Person->>R: Pay in the checkout
    Person->>G: Send the signed payment result
    G->>P: Check the signature and the payment
    P->>K: payment.succeeded (signed)
    K->>B: payment.succeeded
    B->>B: CONFIRMING
    B->>I: Confirm the seats (HTTP)
    I-->>B: CONFIRMED
    B->>B: CONFIRMED, create the PNR
    B->>K: booking.confirmed.requested
    K->>N: booking.confirmed.requested
    N-->>Person: Ticket email

    alt Payment fails, time runs out, or the customer cancels
        B->>B: COMPENSATING
        B->>I: Release the seats (HTTP)
        opt Money was already paid
            B->>K: payment.refund.requested
            K->>P: payment.refund.requested
            P->>R: Refund, with a key that stops a second refund
            P->>K: payment.refunded
            K->>B: payment.refunded
        end
        B->>B: CANCELLED
    end
```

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

## How search stays up to date

Search never reads the Admin or Inventory databases. It keeps its own copy and updates it from events.

```mermaid
flowchart LR
    Admin["Admin<br/>changes a timetable"] --> C{{"irctc.catalog.v1"}}
    Inventory["Inventory<br/>seats held, booked or released"] --> V{{"irctc.inventory.v1"}}
    C --> Search["Search<br/>skips repeated and old events"]
    V --> Search
    Search --> DB[("PostgreSQL<br/>its own copy, plus jobs to do")]
    DB -->|indexer, every second| ES[("Elasticsearch<br/>stations, trains,<br/>schedules, availability")]
    Browser["Browser"] --> Gateway["Gateway"]
    Gateway -->|find trains| Query["Search queries"]
    Query --> ES
    Gateway -->|live seat map| Inventory

    classDef service fill:#1f2937,stroke:#9ca3af,color:#ffffff
    classDef topic fill:#b45309,stroke:#fcd34d,color:#ffffff
    classDef store fill:#166534,stroke:#86efac,color:#ffffff
    class Admin,Inventory,Search,Browser,Gateway,Query service
    class C,V topic
    class DB,ES store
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
