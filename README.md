# IRCTC

[![CI](https://github.com/vamshiG24/IRCTC/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vamshiG24/IRCTC/actions/workflows/ci.yml)

Railway reservation project using JavaScript and Node.js for the backend: search trains, choose seats, pay with a test payment, and get a demo ticket.

## Architecture overview

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 18, "rankSpacing": 55}}}%%
flowchart TB
    Browser["Browser<br/>React + Vite"]
    Nginx["Nginx (:5173)<br/>website files, /api proxy"]
    Gateway["API Gateway (:3000)<br/>rate limits, login check, circuit breakers"]
    Browser -->|HTTP| Nginx -->|/api| Gateway

    User["User<br/>(:3001)"]
    Admin["Admin<br/>(:3003)"]
    Search["Search<br/>(:3004)"]
    Inventory["Inventory<br/>(:3005)"]
    Booking["Booking<br/>(:3006)"]
    Payment["Payment<br/>(:3007)"]
    Notification["Notification<br/>(:3002)"]

    Gateway -->|/auth, /users| User
    Gateway -->|/admin| Admin
    Gateway -->|/search| Search
    Gateway -->|/inventory| Inventory
    Gateway -->|/bookings| Booking
    Gateway -->|/payments| Payment
    Gateway ~~~ Notification

    Redis[("Redis<br/>sessions, OTP,<br/>rate limits, cache")]
    UserDB[("PostgreSQL<br/>users")]
    AdminDB[("PostgreSQL<br/>admin")]
    SearchDB[("PostgreSQL<br/>search")]
    InventoryDB[("PostgreSQL<br/>inventory")]
    BookingDB[("PostgreSQL<br/>booking")]
    PaymentDB[("PostgreSQL<br/>payments")]
    NotificationDB[("PostgreSQL<br/>notifications")]

    Gateway ---> Redis
    User --> Redis
    User --> UserDB
    Admin --> AdminDB
    Search --> SearchDB
    Inventory --> InventoryDB
    Booking --> BookingDB
    Payment --> PaymentDB
    Notification --> NotificationDB

    Google["Google<br/>Sign-In"]
    Elastic[("Elasticsearch<br/>4 indexes")]
    Kafka{{"Apache Kafka<br/>5 topics + 6 dead-letter topics"}}
    Razorpay["Razorpay<br/>Test Mode"]
    Gmail["Gmail<br/>SMTP"]

    User ---> Google
    Search ---> Elastic
    Payment ---> Razorpay
    Notification ---> Gmail

    User --->|sends| Kafka
    Admin --->|sends| Kafka
    Search ----|reads| Kafka
    Inventory <--->|both| Kafka
    Booking <--->|both| Kafka
    Payment <--->|both| Kafka
    Notification ----|reads| Kafka

    classDef edge fill:#1d4ed8,stroke:#93c5fd,color:#ffffff
    classDef service fill:#1f2937,stroke:#9ca3af,color:#ffffff
    classDef kafka fill:#b45309,stroke:#fcd34d,color:#ffffff
    classDef store fill:#166534,stroke:#86efac,color:#ffffff
    classDef outside fill:#6b21a8,stroke:#d8b4fe,color:#ffffff
    class Browser,Nginx,Gateway edge
    class User,Admin,Search,Inventory,Booking,Payment,Notification service
    class Kafka kafka
    class Redis,Elastic,UserDB,AdminDB,SearchDB,InventoryDB,BookingDB,PaymentDB,NotificationDB store
    class Google,Razorpay,Gmail outside
```

On the Kafka lines, "sends" means the service publishes events, "reads" means it receives them, and "both" means it does both. Services also make a few [direct calls](docs/ARCHITECTURE.md#direct-calls-between-services) to each other.

More diagrams in [Architecture](docs/ARCHITECTURE.md): [Kafka topics](docs/ARCHITECTURE.md#kafka-who-sends-what-to-whom), [Redis keys](docs/ARCHITECTURE.md#redis-what-is-stored), [calls between services](docs/ARCHITECTURE.md#direct-calls-between-services), [a request through the gateway](docs/ARCHITECTURE.md#a-request-through-the-gateway), [booking step by step](docs/ARCHITECTURE.md#booking-a-ticket) and [search](docs/ARCHITECTURE.md#how-search-stays-up-to-date).

Optional [multicore Gateway and Search HTTP workers](CLUSTERING.md) use Node.js cluster with a single Search background runtime. The default remains single-process for benchmark comparisons.

- `frontend/`: React and JavaScript website with an animated 3D railway, search, authentication, booking, demo payment, tickets and an admin studio. See the [frontend guide](frontend/README.md).
- `backend/`: contains independent microservices. Each service owns its Node.js package and dependencies.
- `backend/userservice/`: Express server with Helmet and cookie-parser.
- `backend/apigateway/`: client entry point with routing, JWT/session authentication, Redis rate limits, and a userservice circuit breaker.
- `backend/searchservice/`: Elasticsearch-backed public train/station search, Kafka catalogue indexing, durable projection jobs, and private admin snapshot sync; see its [guide](backend/searchservice/README.md).
- `backend/inventoryservice/`: dated train/coach/seat inventory, live segment availability, Kafka catalogue processing and availability outbox, and admin run cancellation; see its [guide](backend/inventoryservice/README.md).
- `backend/paymentservice/`: local MOCK payments and Razorpay Test Mode adapter, durable Kafka commands/results, and refunds. See the [complete Postman workflow](backend/paymentservice/README.md).
- `backend/bookingservice/`: authenticated bookings, segment seat holds, durable saga compensation, admin fares, and demo PNR tickets. See its [guide](backend/bookingservice/README.md).
- `backend/adminservice/`: admin APIs for catalogue/timetables/coaches, with a dedicated PostgreSQL database, gateway admin-role authorization, and Kafka outbox publishing; see the [API guide](backend/adminservice/API.md).
- `backend/notificationservice/`: Kafka consumer that sends OTP and welcome emails using Gmail/Nodemailer.
- `backend/shared/`: notification contracts, OTP encryption, service URL helpers, and reusable gateway identity middleware; no shared database access.

The API entry point is **`http://localhost:3000`** through `backend/apigateway`. Run `docker compose up -d --build` from the repository root to start the backend. Its [gateway guide](backend/apigateway/README.md) covers token/session validation, circuit-breaker behavior, configuration, and the Postman URLs. Notification delivery continues through Kafka.

For the React website, run `npm install` and `npm run dev` inside `frontend`, then open **http://localhost:5173**. The frontend proxies API traffic through the gateway and uses the existing HttpOnly cookies. Alternatively, stop the Vite server and run `docker compose --profile web up -d --build` to include the production Nginx frontend on port 5173. Published schedules and configured project fares are required for bookings; destination inspiration is not a fake timetable. The [frontend guide](frontend/README.md) includes setup, Google origin configuration, testing, and available screens.

## Local infrastructure

From the project root, create the Docker Compose environment file:

```powershell
Copy-Item .env.example .env
```

Choose passwords in the root `.env`, then start the infrastructure:

```powershell
docker compose up -d
docker compose ps
```

The [notification database guide](backend/notificationservice/README.md) covers processed-event storage, first-run migration, and inspecting delivery status in pgAdmin. The root `.env` supplies Docker Compose settings. Each Node.js service has its own `.env`; all real environment files are ignored by Git. The bind address and host ports are configurable; the template binds to the local computer only. Compose starts the gateway and all seven Node.js services, performs migrations, and initializes Kafka topics. The optional host-run mode is described below.

Keep the Compose project name `irctc` stable. Compose uses it to identify this project's containers and named volumes. Renaming it creates a separate stack and data volumes; an older running stack can then occupy the same published ports. Run `docker compose` commands from this project root to manage the existing stack.

| Service | Host endpoint with template settings | Data volume |
| --- | --- | --- |
| Redis Stack | Internal: `redis:6379` | `redis_data` |
| API gateway | <http://localhost:3000> | Stateless |
| Admin service | Internal: `adminservice:3003` | Dedicated `irctc_admin` database |
| Search service | Internal: `searchservice:3004` | Dedicated `irctc_search` database |
| Inventory service | Internal: `inventoryservice:3005` | Dedicated `irctc_inventory` database |
| Booking service | Internal: `bookingservice:3006` | Dedicated `irctc_booking` database |
| Payment service | Internal: `paymentservice:3007` | Dedicated `irctc_payments` database |
| Elasticsearch | Internal: `elasticsearch:9200` | `elasticsearch_data` |
| Kibana | <http://localhost:5601> | Saved objects in Elasticsearch |
| RedisInsight (bundled in Redis Stack) | <http://localhost:8001> | Runs in the Redis container |
| PostgreSQL | Internal: `postgres:5432` | `postgres_data` |
| pgAdmin | <http://localhost:8081> | `pgadmin_data` |
| Kafka broker | Internal: `kafka:19092` | `kafka_data` |
| Kafka UI (Kafbat) | <http://localhost:8082> | Reads the Kafka broker |

Set these values in `backend/userservice/.env`, substituting the Redis and PostgreSQL passwords chosen in the root `.env`:

```dotenv
REDIS_URL=redis://:YOUR_URL_ENCODED_REDIS_PASSWORD@localhost:6379
DATABASE_URL=postgresql://irctc_user:YOUR_URL_ENCODED_PASSWORD@localhost:5432/irctc_users?schema=public
```

The existing service `.env` URLs may retain localhost for optional host-run development. In Docker, Compose overrides the URL hosts with service DNS names while preserving credentials, database names, and query parameters. If database names or credentials change, update the URLs accordingly. URL-encode special characters in passwords when building connection URLs. Choose a Redis password without spaces because Redis Stack passes `REDIS_ARGS` as command arguments.

Log in to pgAdmin with `PGADMIN_DEFAULT_EMAIL` and `PGADMIN_DEFAULT_PASSWORD`. Register a server using host `postgres`, port `5432`, maintenance database `irctc_users`, username `irctc_user`, and the PostgreSQL password from the root `.env`. Inside Docker, pgAdmin connects using the Compose service name, rather than the host's published port.

The `redis` service uses `redis/redis-stack`, which includes both the Redis server and RedisInsight, following the [official Redis Stack Docker setup](https://redis.io/docs/latest/operate/oss_and_stack/install/archive/install-stack/docker/). The default stack publishes only `8001:8001` for its GUI; Redis port 6379 stays inside Docker. Open <http://localhost:8001> and connect using host `redis`, port `6379`, and `REDIS_PASSWORD` from the root `.env`. The GUI's host port can be changed with `REDISINSIGHT_PORT`. Redis persistence is enabled with AOF and the `redis_data` volume.

After replacing the previous separate RedisInsight service, apply the updated Compose file with `docker compose up -d --remove-orphans`.

Check Redis and PostgreSQL:

```powershell
docker compose exec redis redis-cli ping
docker compose exec postgres sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Stop the infrastructure with `docker compose down`; named volumes retain the data. PostgreSQL initialization credentials are applied when its data volume is first created. Changing the `.env` password later does not change an existing database user's password. If an earlier standalone Redis container is already using the chosen port, stop that container or choose another `REDIS_PORT` before starting Compose.

Volume locations and container settings follow the official [PostgreSQL image](https://hub.docker.com/_/postgres), [pgAdmin container](https://www.pgadmin.org/docs/pgadmin4/9.18/container_deployment.html), and [Redis Docker](https://redis.io/tutorials/operate/orchestration/docker/) documentation.

## Docker network boundaries

The default `compose.yaml` runs the application and infrastructure together. It publishes gateway port `3000` and local GUI ports `8001`, `8081`, `8082`, and `5601`. With `--profile web` it also publishes the website on port `5173`. Userservice `3001`, notificationservice `3002`, adminservice `3003`, searchservice `3004`, inventoryservice `3005`, bookingservice `3006`, paymentservice `3007`, Elasticsearch `9200`, PostgreSQL `5432`, Redis `6379`, and Kafka `9092` are not published to the host. `EXPOSE` in a Dockerfile documents an internal port; it does not publish it.

| Network | Members | Purpose |
| --- | --- | --- |
| `application` | Gateway and all seven services | App communication and outbound access for Google, Gmail and Razorpay |
| `data` (`internal: true`) | App services, PostgreSQL, Redis, Kafka, migration/init jobs, admin tools | Private datastore and broker traffic |
| `tools` | Redis Stack, pgAdmin, Kafka UI, Kibana | Locally published management interfaces |
| `web` | Frontend (Nginx), gateway | Website traffic to the gateway, from one fixed address the gateway trusts |

The gateway routes to `http://userservice:3001`; gateway and userservice connect to `redis:6379`, and the user/notification services use `kafka:19092`. PostgreSQL is `postgres:5432`. Service DNS names replace fixed container IPs. The user service accepts forwarding headers only with the shared gateway key, and Compose forces `REQUIRE_GATEWAY=true`. Its trusted-proxy range is `uniquelocal` for Docker private addresses; unsigned requests have forwarding headers removed and are rejected except for `/health`. Access JWT and active-session validation run once in the gateway. It replaces client identity headers with verified user/session IDs. Userservice authenticates the gateway key and reads that identity through `backend/shared/gatewayIdentity.js`; it does not reverify access JWTs or look up the session on protected requests. Userservice still issues tokens, verifies/rotates refresh tokens, and revokes sessions. Protected routes require trusted gateway identity even when direct public requests are enabled for host development.

Application containers retain outbound access for Google signing keys and Gmail SMTP. Datastores are attached to the internal network. GUI bindings use `GUI_BIND_ADDRESS` (loopback by default), independently of `DOCKER_BIND_ADDRESS` for the gateway. Publish the gateway only when deploying; GUI tools are intended for local development/administration.

Each app has a Dockerfile using the service's own package lock. Linux dependencies are installed inside the image, and shared source is copied into the build. The root `.dockerignore` excludes `.env` files, host `node_modules`, Git metadata, tests, and local tooling folders. Runtime secrets enter through `env_file`, not image layers. Containers run as the `node` user. The notification migration job creates its dedicated database/role, applies SQL migrations, and imports existing Redis markers once. Bootstrap admin credentials are provided only to that one-shot job. A separate userservice image target includes Prisma CLI for the one-shot migration job; the runtime target prunes development dependencies.

`userservice-migrate` runs `prisma migrate deploy` after PostgreSQL is healthy. Userservice waits for that job, Redis, and Kafka topic initialization. The gateway waits for Redis and the six services it forwards to, and all eight Node.js containers (the gateway and seven services) have health checks. Existing named volumes and account data are retained when containers are recreated.

The helper `backend/shared/serviceUrls.js` lets Compose replace only Redis/PostgreSQL host and internal port using `REDIS_HOST` / `REDIS_INTERNAL_PORT` and `DATABASE_HOST` / `DATABASE_INTERNAL_PORT`. URL credentials, paths, and query parameters are preserved, so the same ignored `.env` files continue to support host-run development.

## Optional host-run development

For running Node.js services and tests directly on Windows, explicitly enable loopback database/broker ports using the override. Stop the containerized app stack first to prevent duplicate publishers/workers and a port-3000 conflict:

```powershell
docker compose down
docker compose -f compose.yaml -f compose.host.yaml up -d redis postgres kafka kafka-init pgadmin kafka-ui
```

Then run `npm run dev` in each service folder using the existing host `.env` files. Host mode uses `localhost:3001` for userservice, localhost Redis/PostgreSQL/broker URLs, and the development `REQUIRE_GATEWAY` setting. Apply migrations from the host userservice folder if needed. This override is for local debugging/testing; the default Docker stack keeps those ports unpublished. Switch back with:

```powershell
docker compose -f compose.yaml -f compose.host.yaml down
docker compose up -d --build
```

For container-only diagnostics:

```powershell
docker compose ps -a
docker compose logs -f apigateway userservice notificationservice
docker compose exec userservice node -e "fetch('http://localhost:3001/health').then(r=>r.text()).then(console.log)"
docker compose exec notificationservice node -e "fetch('http://localhost:3002/ready').then(r=>r.text()).then(console.log)"
```

## Tests and CI

[GitHub Actions](.github/workflows/ci.yml) checks every push to `main` and every pull request:

1. **Backend tests** run against real PostgreSQL, Redis, Kafka and Elasticsearch containers.
2. **Website** formatting check, tests and production build.
3. **Docker images** are built only after the first two pass.

To run the same backend tests on your computer, install the services' packages first. The databases below are temporary and use their own ports, so your data is not touched:

```powershell
docker compose -f ci/compose.yaml up -d --wait
node ci/runBackendTests.js
docker compose -f ci/compose.yaml down
```

## User service

The default Docker workflow starts this service with `docker compose up -d --build`. It listens on internal port 3001; clients use the API gateway on port 3000. Inspect it with `docker compose logs -f userservice`. For host-run development, enable `compose.host.yaml` as described above, then run `npm run dev` in `backend/userservice`.

The user service loads `backend/userservice/.env` through `config/index.js`. Copy `.env.example` to `.env` when setting up another checkout. Supported settings are `PORT` (default `3001`), `NODE_ENV` (default `development`), and `LOG_LEVEL` (default `info`). Existing environment variables take priority over `.env` values.

`config/logger.js` provides the shared Winston logger. Startup, request, and error logs are written to the console as JSON with a timestamp and service name.

`config/redis.js` exports `redisClient` and `connectRedis()`. Set `REDIS_URL` in the service `.env` to a reachable Redis server. The address is read only from the environment, with no hardcoded fallback. `.env` is excluded from Git. Importing the module does not open a connection. Call and await `connectRedis()` before using the client, and handle connection failures. Connection attempts time out after five seconds; automatic reconnection is disabled, and the caller can explicitly retry. Close the client with `await redisClient.close()` when finished.

The HTTP server waits for Redis and Kafka during startup. The terminal logs `Redis connection successful`, `Kafka producer connected`, and `User service running at http://localhost:<PORT>`. If a dependency cannot connect, startup logs an error and exits. The same process polls the welcome outbox while it runs and closes Redis, Kafka, and Prisma connections on shutdown.

`config/prisma.js` exports a PostgreSQL Prisma Client singleton. Set `DATABASE_URL` in the service `.env`, using `.env.example` as a template. The client is cached on `globalThis` so repeated imports and module reloads share one client and connection pool per process. Import it with `const prisma = require('./config/prisma')`; Prisma connects when first used. Do not disconnect it after each request. Use `await prisma.$disconnect()` during application shutdown or at the end of a standalone script.

Run `npm run prisma:generate` after changing `prisma/schema.prisma`, and `npm run prisma:validate` to validate the schema. The `User` model maps to the `users` table and includes a UUID, first name, last name, unique email, optional password hash, email verification flag, and creation/update timestamps. A null password hash allows for future Google authentication; password-based signup must still require a password and store its hash. Normalize emails with the same lowercase-and-trim rule used by the OTP helpers before storing or querying them. Set `isEmailVerified` only after successful server-side verification. OTP records remain in Redis.

The initial `init_users` migration creates the `users` table and its unique email index, with a nullable password hash for future Google authentication. It has been applied to the local development database. For another database, run `npx prisma migrate deploy` from `backend/userservice` to apply the checked-in migrations, then run `npm run prisma:generate`. For future development schema changes, create a migration with `npx prisma migrate dev --name <change_name>`. Compose waits for PostgreSQL and the one-shot `userservice-migrate` container before starting the HTTP service.

This JavaScript/CommonJS service uses the supported `prisma-client-js` generator with Prisma 7 and the PostgreSQL driver adapter. This generator is deprecated; the newer `prisma-client` generator outputs TypeScript and requires a different build setup.

## Signup email OTP helpers

`backend/userservice/utils/email.js` exports `sendOtp(email)` and `verifyOtp(email, otp)` for signup verification, plus the shared `normalizeEmail(email)` helper. The signup controller calls these helpers from the authentication routes below.

The user service queues encrypted OTP email requests in Kafka; `backend/notificationservice` sends them through Gmail SMTP with Nodemailer. Set `GMAIL_USER`, `GMAIL_APP_PASSWORD`, and optionally `EMAIL_FROM_NAME` in `backend/notificationservice/.env`. These credentials are no longer needed in userservice. Enable Google 2-Step Verification and create an [App Password](https://support.google.com/accounts/answer/185833) named `IRCTC`; use that generated password for SMTP. Some Google accounts restrict App Password availability. Spaces in a copied App Password are removed by the notification config loader.

```dotenv
GMAIL_USER=your-address@gmail.com
GMAIL_APP_PASSWORD=your_google_app_password
EMAIL_FROM_NAME=IRCTC Demo
```

Nodemon watches `.env` and application files in each service. Restart `npm run dev` after changing `nodemon.json`; `npm start` requires manual restarts after configuration changes. `notificationservice/config/mailer.js` exports its Nodemailer transporter with connection and socket timeouts. It sends from the authenticated Gmail address. Gmail SMTP remains subject to Google's sending limits; see the [Nodemailer Gmail guide](https://nodemailer.com/guides/using-gmail).

`OTP_SECRET` is a separate server secret used to protect stored OTP digests; generate at least 32 random characters and share it between instances of this service. Local setup includes a generated secret in the ignored service `.env`.

```javascript
const { sendOtp, verifyOtp } = require('./utils/email');

await sendOtp(email); // Kafka acknowledges the request; resolves to { expiresIn: 300 }.
const verified = await verifyOtp(email, otp); // OTP must be a six-digit string.
```

Codes expire five minutes after the request, including time spent waiting in Kafka. Redis stores an HMAC digest; the broker stores the OTP encrypted with AES-256-GCM. A correct verification consumes the code atomically, and five wrong attempts invalidate it. Sending again requires a 60-second cooldown. Invalid, expired, consumed, and locked codes return `false`. Bad email input throws `400`; sending too soon throws `429` with `retryAfter`; missing configuration or Kafka publication failure returns `503`. A publication failure clears only that issuance's OTP and cooldown. A `202` response means queued, and SMTP failure happens asynchronously in the notification service. The worker skips expired codes. SMTP acceptance does not guarantee inbox delivery.

The signup controller checks `verifyOtp()` before creating the account in its server-side flow. A separate successful verification response is not a reusable proof of verification for another request.

Run `npm run test:otp` from `backend/userservice` with Redis available. These tests capture Kafka publication and clean up unique temporary Redis keys; they never send real emails.

## Signup API

`controllers/auth.controller.js` exports `sendSignupOtp` and `signup`. Routes are mounted at `/api/v1/auth`:

| Method | Path | Request body | Success |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/signup/otp` | `{ "email": "person@example.com" }` | `202`, message and OTP expiry |
| POST | `/api/v1/auth/signup` | First name, last name, email, password, and OTP | `201`, message and public user fields |

Example signup body after receiving the code:

```json
{
  "firstName": "Alex",
  "lastName": "Kumar",
  "email": "person@example.com",
  "password": "a long unique password",
  "otp": "042891"
}
```

Names are trimmed and must contain 1–100 characters. Emails use the same normalization as the OTP helpers. Password signup requires a password of 15–128 characters and never trims the password. Passwords are hashed using [Argon2id](https://github.com/ranisalt/node-argon2); plaintext passwords and hashes are excluded from responses. The server chooses the new user's ID and marks the email verified only after accepting its OTP. An existing email returns `409`, including duplicate-email races enforced by the database unique index.

The request-code endpoint allows 10 requests per client IP in 15 minutes, and signup allows 20, using shared Redis counters. The email-specific 60-second resend cooldown and five OTP attempts also apply. The service uses Express's socket-derived IP; configure trusted proxies explicitly when adding a gateway. If account creation fails after a correct OTP is consumed, request a new OTP before retrying.

Run `npm run test:auth` with PostgreSQL and Redis available. Tests exercise HTTP handlers, hash real passwords, and check welcome outbox creation. Kafka publication is mocked, and temporary users, outbox rows, and Redis keys are cleaned up. Stop the running user service before tests so its background publisher does not pick up test outbox rows; use a separate test database for concurrent development/testing.

## Cookie login and refresh sessions

Authentication routes are under `/api/v1/auth`:

| Method | Path | Input | Result |
| --- | --- | --- | --- |
| POST | `/login` | Email and password | Public user data and two HTTP-only cookies |
| POST | `/refresh` | Refresh-token cookie | Rotated access and refresh cookies |
| POST | `/logout` | Existing authentication cookies | Revoked session and cleared cookies |
| GET | `/me` | Access-token cookie | Current user's public profile |

Login verifies the Argon2id password hash and requires a verified email. Missing accounts, incorrect passwords, and future Google-only accounts receive the same `401` credential error. Passwords and tokens are excluded from JSON responses. Successful signup is followed by a separate login request.

The `accessToken` cookie lasts 15 minutes and has path `/`. The `refreshToken` cookie lasts 7 days and has path `/api/v1/auth`. Both use `HttpOnly` and `SameSite=Lax`, with `Secure` enabled when `NODE_ENV=production`; production requires HTTPS. Cookies are host-only. Set `FRONTEND_ORIGIN` and `API_ORIGIN` to the exact trusted origins without trailing slashes. Credentialed CORS allows those origins, and unsafe auth requests from untrusted browser origins are rejected. Local defaults are `http://localhost:5173` for the frontend and `http://localhost:3001` for the API. Use a same-site frontend/API deployment with the current cookie policy.

`ACCESS_TOKEN_SECRET` and `REFRESH_TOKEN_SECRET` in the service `.env` must be separate random secrets, each at least 32 characters long. Local setup includes generated values. JWTs use HS256 with pinned algorithm, issuer, audience, token type, and expiry checks. Tokens contain user/session IDs, rather than passwords or profile data.

Redis stores one `userservice:session:<sessionId>` record per login, containing the user ID and a SHA-256 hash of the current refresh token. Refresh atomically replaces that hash and renews the seven-day session lifetime. Replaying a previously rotated, signed refresh token revokes that entire session. Serialize frontend refresh requests: simultaneous use of one refresh token is treated as reuse and requires a new login. Existing access tokens otherwise remain valid until expiry while their Redis session is active. Logout and refresh-token replay revoke access immediately for subsequent requests through the gateway authentication middleware; Redis must be available for protected requests. Separate logins have independent sessions.

Password and Google login also cache the public profile under `userservice:profile:<userId>` for 12 hours (43,200 seconds). The cache contains only ID, first/last names, email, verification flag, and creation/update timestamps. Password hashes, Google identity IDs, tokens, and session data are excluded. `/me` validates the access token and Redis session first, then reads this profile cache; a miss, expired entry, or malformed entry falls back to PostgreSQL and repopulates the cache. Reads do not extend its TTL. Profile cache errors fall back to the database where possible; authentication still depends on Redis sessions. Login and successful refresh overwrite the profile with current database values, and logout clears it. Other active sessions remain usable and repopulate the shared profile when needed. Existing keys retain their previous TTL until login, successful refresh, or cache repopulation writes them again.

`utils/userProfile.js` exports `invalidateUserProfile(userId)` for future profile-edit, account-disable, and account-delete handlers to call after successful database changes. Direct database edits can remain visible as stale profile data for up to 12 hours; refresh checks PostgreSQL immediately and clears the cache/revokes that session if the user was deleted or unverified. The profile cache is separate from the seven-day session record. In RedisInsight, inspect `userservice:profile:*` after login to see the public profile and its TTL.

Login allows 20 requests per IP per 15 minutes; refresh and logout each allow 60. No PostgreSQL schema changes are required for sessions.

In Postman, send `POST http://localhost:3000/api/v1/auth/login` with a registered user's credentials:

```json
{
  "email": "person@example.com",
  "password": "a long unique password"
}
```

Postman stores the response cookies in its cookie jar. Keep cookies enabled and use the same hostname for `GET /api/v1/auth/me`, `POST /api/v1/auth/refresh`, and `POST /api/v1/auth/logout`. Refresh and logout need no JSON body. Inspect cookies through Postman's Cookies control. For the browser frontend, include cookies explicitly:

```javascript
await fetch('http://localhost:3000/api/v1/auth/login', {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
```

Run `npm run test:login` for cookie/token tests. `npm test` runs authentication, OTP, Google, outbox, and the real Kafka pipeline tests; PostgreSQL, Redis, and Kafka must be available. Stop the normal user service first as explained above. SMTP is mocked throughout the tests. The Kafka pipeline test uses disposable topics/groups and deletes them afterward. Token and cookie APIs follow the [jsonwebtoken documentation](https://github.com/auth0/node-jsonwebtoken) and [Express cookie API](https://expressjs.com/en/5x/api.html#res.cookie).

## Google Identity Services sign-in

This integration uses the GIS Sign in with Google JavaScript button and a backend ID-token verification endpoint. Google's official `google-auth-library` checks the signature, issuer, expiry, and configured client audience. A five-minute, one-use Redis challenge and HTTP-only browser cookie bind the ID token's nonce to the browser. Only successfully verified credentials can create an account or issue the application's existing access/refresh cookies. Google account identity is stored in the optional unique `User.googleId` field using Google's stable `sub` value. The `add_google_identity` migration has been applied locally.

Set up a Web application OAuth client in Google Cloud / Google Auth Platform, following the [official GIS setup guide](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid). Configure branding and the audience; if using External/Testing, add the Google accounts you will test with. For the test page through the gateway, add these Authorized JavaScript origins:

```text
http://localhost
http://localhost:3000
```

If a future frontend runs on `http://localhost:5173`, add that origin too. This implementation uses the GIS popup JavaScript callback and sends the credential using fetch. It requires `GOOGLE_CLIENT_ID`; no authorization-code redirect URI or Google client secret is used for this flow. The Gmail App Password used for OTP email sending is separate.

Add your web client ID to `backend/userservice/.env`:

```dotenv
GOOGLE_CLIENT_ID=your_web_client_id.apps.googleusercontent.com
```

Run `docker compose up -d --build`, add `http://localhost:3000` to the Google client Authorized JavaScript origins, and open <http://localhost:3000/auth/google-test>. The development-only page loads the official GIS SDK, fetches a challenge, initializes the button with its nonce, and submits the ID token as `credential`. It provides one Continue with Google button, email/password sign-in, missing-name completion for new users, checking `/me`, and logout. Google tokens are kept in page memory only. The page and assets are not served when `NODE_ENV=production`.

| Method | Route under `/api/v1/auth` | Purpose |
| --- | --- | --- |
| GET | `/google/challenge` | Return the public client ID and nonce; set the challenge cookie |
| POST | `/google` | Verify `{ "credential": "<Google ID token>" }`, match an existing account or create one, and sign in |

The frontend must pass `credentials: 'include'` to both the challenge request and credential submission. Pass the returned nonce to `google.accounts.id.initialize`, then send its callback's `response.credential` to the backend. Direct GIS form/redirect posts using `g_csrf_token` are not this integration's input flow; our callback-based flow requires its own browser challenge cookie and nonce. The backend never trusts a submitted email, Google ID, or verification flag in place of Google's verified token. See [Google's server verification guide](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token).

New Google-only users receive `passwordHash: null`. Gmail and verified Google Workspace identities can create verified accounts directly. If the verified Google email matches an existing verified account with no Google identity, the same endpoint attaches `googleId` and signs in to that account. The user ID, profile names, and password hash are preserved; both sign-in methods continue to work. The endpoint returns `201` for a new account and `200` for an existing account. Missing or overlong Google names on a new account return `422`; the same unconsumed challenge can be retried with valid `firstName` and `lastName`. Returning users are found by `googleId`; their local email is not overwritten automatically when Google's email changes.

Automatic matching requires a verified Google email for which Google is authoritative: Gmail, or a Google Workspace identity with the signed `hd` claim. A non-Google-hosted address cannot automatically create or attach an identity even when `email_verified` is true; use email/password signup and sign-in for those addresses. Existing unverified local accounts return `403`, and an email already bound to a different Google identity returns `409`. Conditional updates and database unique indexes protect simultaneous sign-ins. The separate `/google/link` and `/google/link/challenge` routes and link mode have been removed. Browser and Postman cookie jars are separate; use the page's Check /me button to verify the browser session.

Google challenge requests allow 30 requests per IP per 15 minutes, and Google sign-in allows 20. Challenges are consumed atomically, and a new challenge invalidates the previous challenge cookie's record. Complete one Google flow at a time per browser.

Run `npm run test:google` for Google integration tests, or `npm test` for the full suite. Google certificate retrieval is replaced with local RSA public keys in tests; Google's SDK performs real signature, issuer, audience, and expiry validation on locally signed test tokens. Tests use only temporary database users and Redis state. Live Google sign-in requires your configured client ID and a browser interaction.

## Kafka notification service

The Compose stack uses a single Apache Kafka broker/controller in KRaft mode, with persistent storage and no ZooKeeper. Kafka listens on `kafka:19092` for Docker services. The optional host-development override also publishes `localhost:9092`. Kafbat UI connects through the internal listener and is available at <http://localhost:8082>. `KAFKA_PORT`, `KAFKA_ADVERTISED_HOST`, and `KAFKA_UI_PORT` are root `.env` settings. Update both services' `KAFKA_BROKERS` if the external port changes. This local setup uses plaintext transport and loopback-bound published ports; a deployed Kafka cluster needs its own authenticated, encrypted configuration. See the [Apache Docker guide](https://hub.docker.com/r/apache/kafka) and [Kafbat setup](https://ui.docs.kafbat.io/overview/getting-started).

`kafka-init` creates these topics after Kafka becomes healthy. It exits successfully after initialization; it is not a continuously running service.

| Topic | Purpose | Retention |
| --- | --- | --- |
| `irctc.notifications.v1` | Version 1 OTP and welcome email events | 24 hours |
| `irctc.notifications.dlq.v1` | Failed event IDs, reason codes, and source offsets | 7 days |

Both topics have three partitions and one replica for local development. Messages are keyed by a hash of the normalized email to keep a recipient's events in partition order. `signup.otp.requested` contains the recipient, expiry, and encrypted OTP; `user.welcome.requested` contains only the user ID, email, and first name. Passwords, password hashes, access tokens, refresh tokens, and SMTP secrets are excluded. Broker retention is asynchronous segment cleanup, not a precise per-message TTL; OTP expiry is enforced independently by the worker and user service.

```mermaid
sequenceDiagram
  participant Client
  participant Users as User service
  participant DB as PostgreSQL / Redis
  participant Kafka
  participant Notifications as Notification service
  participant Gmail
  Client->>Users: Request signup OTP
  Users->>DB: Store OTP digest and cooldown in Redis
  Users->>Kafka: Publish encrypted OTP request
  Users-->>Client: 202 Verification email queued
  Kafka->>Notifications: OTP event
  Notifications->>Gmail: Send OTP email
  Client->>Users: Signup with OTP / Google credential
  Users->>DB: Verify identity, then create user and welcome outbox row atomically
  Users-->>Client: Account created
  Users->>Kafka: Background outbox publisher sends welcome event
  Kafka->>Notifications: Welcome event
  Notifications->>Gmail: Send welcome email
```

The user service alone generates and verifies signup OTPs; the notification service does not access userservice OTP keys or the users database. It owns a separate `irctc_notifications` PostgreSQL database and `processed_events` table for durable delivery history and processing leases. Its runtime does not use Redis. The welcome event is created only for a new account, including Google signup; repeat login and attaching Google to an existing account do not create another welcome event.

`withWelcomeEvent()` uses Prisma nested writes to commit the account and welcome event in one PostgreSQL transaction. A background publisher polls pending rows once a second, publishes with Kafka acknowledgement, then sets `publishedAt`. Kafka failures retain the event and retry with exponential backoff up to 60 seconds. A crash after Kafka accepts the event but before PostgreSQL is updated can republish the same event ID. Published rows are retained for inspection; add a retention job when the project needs one.

The notification service consumes with group `irctc-email-notifications-v1`, including retained backlog on its first run. Each event gets up to three SMTP attempts with backoff. Accepted messages have a durable PostgreSQL `sent` record and stable email Message-ID. Unique event IDs and renewable five-minute processing leases prevent concurrent delivery. Status writes are retried three times without repeating accepted SMTP sends. Crashed workers can be recovered after lease expiry. Records are retained until explicitly archived or deleted. Malformed events and exhausted delivery failures produce sanitized dead-letter metadata; the original email content, OTP, and raw SMTP errors are not copied into the DLQ. Unknown infrastructure failures leave the Kafka offset uncommitted for retry. An offset is committed only after successful handling or acknowledged dead-letter publication. DLQ records are diagnostic; there is no automatic redrive endpoint.

Delivery is **at least once**. SMTP acceptance followed by a crash before PostgreSQL records success can produce a duplicate email on retry. The deduplication marker reduces duplicates but cannot make Gmail delivery exactly once. SMTP success also does not prove inbox delivery. OTP requests are acknowledged only after broker publication; a process crash between Redis reservation and publication may leave a cooldown without an email, so requesting again after the cooldown recovers.

For a new checkout, copy each service's `.env.example` to `.env`. Configure Gmail only in `backend/notificationservice/.env`. Set userservice and gateway Redis URLs to the local Redis credentials. Notificationservice uses its own `DATABASE_URL`; its `REDIS_URL` is used only to import legacy processed markers during migration. Set the same independently generated `NOTIFICATION_ENCRYPTION_KEY` in user and notification service files:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

The encryption key is separate from `OTP_SECRET` and JWT secrets. Keep it stable while queued OTP events are pending; a mismatched key prevents decryption. Both service configs default to `KAFKA_BROKERS=localhost:9092` and `KAFKA_NOTIFICATION_TOPIC=irctc.notifications.v1`. The notification config also supplies `KAFKA_DLQ_TOPIC` and its stable consumer group ID. Do not change the group ID simply to restart the worker, as a fresh group replays retained events.

Start the entire application with:

```powershell
cd E:\desktop\IRCTC
docker compose up -d --build
docker compose logs -f apigateway userservice notificationservice
```

The public client API is <http://localhost:3000>. Userservice and notificationservice health endpoints are internal; use `docker compose ps` or execute a health request inside their containers. Startup logs connection and service status. Delivery logs contain event IDs and types, not email addresses, OTPs, or credentials.

Test with the existing Postman signup routes. Request `POST /api/v1/auth/signup/otp` and expect `202` with `message: "Verification email queued"`, then use the emailed code in `POST /api/v1/auth/signup`. A welcome email follows successful creation. A first Google signup also queues a welcome. If the worker is stopped, events wait in Kafka; start it within five minutes to deliver an OTP before expiry. Watch topics and consumer lag in Kafka UI, and inspect failed event metadata in the DLQ when necessary.

Run `npm test` in userservice and then notificationservice, with infrastructure running, the notification SQL migration applied, and the normal user service stopped. User-service pipeline tests need notificationservice dependencies installed. User-service tests cover the transactional outbox and a real Kafka producer/consumer pipeline with mocked SMTP, while notification-service tests cover templates, encryption, expiry, retries, malformed events, and deduplication. No test sends live email.

## Manual test of the complete workflow

Your existing local `.env` files are configured. Keep them when restarting; copying the example files over them would replace credentials. The root `.env` configures Docker, `backend/userservice/.env` configures the user API, `backend/notificationservice/.env` contains Gmail SMTP credentials, and `backend/apigateway/.env` configures routing and gateway authentication. User and notification services must use the same `NOTIFICATION_ENCRYPTION_KEY` and Kafka topic. Gateway and user services must share `ACCESS_TOKEN_SECRET` and a separate `GATEWAY_SHARED_SECRET`; the user/gateway Redis URLs must match the local Docker Redis password. Notificationservice has a separate database URL and role; its legacy Redis URL is only for migration.

Start the complete stack from the repository root:

```powershell
cd E:\desktop\IRCTC
docker compose up -d --build
docker compose ps -a
```

Redis, PostgreSQL, Kafka, Elasticsearch, Kibana, userservice, adminservice, searchservice, notificationservice, and apigateway should become healthy. `kafka-init`, `userservice-migrate`, `notificationservice-migrate`, `adminservice-migrate`, and `searchservice-migrate` exit with code 0 after their initialization work. Open <http://localhost:3000/ready> and expect `status: "ready"`.

Watch the application logs in another terminal:

```powershell
docker compose logs -f apigateway userservice notificationservice
```

Use gateway port `3000` for the Postman requests below. Userservice port 3001 and notification port 3002 are internal-only.

**Postman: request a real OTP**

Use Body → raw → JSON, which sets `Content-Type: application/json`. Replace the placeholder with an inbox you control that is not already registered. Existing emails return `409`.

`POST http://localhost:3000/api/v1/auth/signup/otp`

```json
{ "email": "your-new-email@gmail.com" }
```

Expect HTTP `202`:

```json
{ "message": "Verification email queued", "expiresIn": 300 }
```

The API stores the OTP digest in Redis and publishes an encrypted OTP event. The notification service consumes the event and sends the code to that inbox. Check inbox/spam; `202` confirms queueing, not inbox delivery. Use the code within five minutes of the original request. Requesting another code has a 60-second cooldown.

**Postman: create the account**

`POST http://localhost:3000/api/v1/auth/signup`

```json
{
  "firstName": "Alex",
  "lastName": "Kumar",
  "email": "your-new-email@gmail.com",
  "password": "RailwayDemo@12345",
  "otp": "123456"
}
```

Use the same email as the OTP request, replace `123456` with the received code, and choose your own password of 15–128 characters. The OTP must be a quoted six-digit string. Expect HTTP `201` and `Account created successfully`. The user and welcome event are committed together in PostgreSQL; the background publisher forwards the event to Kafka, and the notification service sends the welcome email. Password signup does not log in automatically.

**Postman: login and session**

`POST http://localhost:3000/api/v1/auth/login`

```json
{
  "email": "your-new-email@gmail.com",
  "password": "RailwayDemo@12345"
}
```

Use the password chosen during signup. Expect HTTP `200` and `accessToken`/`refreshToken` in Postman's cookie jar. Postman automatically sends these cookies on subsequent matching requests; tokens do not appear in the JSON body. Keep the hostname `localhost` consistent.

| Request | Body | Expected result |
| --- | --- | --- |
| `GET http://localhost:3000/api/v1/auth/me` | None | `200`, your user profile |
| `POST http://localhost:3000/api/v1/auth/refresh` | None | `200`, rotated cookies |
| `POST http://localhost:3000/api/v1/auth/logout` | None | `200`, cookies cleared and session revoked |
| `GET http://localhost:3000/api/v1/auth/me` after logout | None | `401` |

**Google signup/sign-in**

Open <http://localhost:3000/auth/google-test> and choose Continue with Google. A new Google account creates a user and queues one welcome email. An existing Google identity or matching verified Gmail/Workspace account signs in to the existing user and does not send another welcome. Google signup does not require the email OTP endpoint. The browser and Postman have separate cookie jars, so use the page's Check /me button to inspect the browser session. In browser DevTools, expand Application → Cookies → the localhost origin to inspect the two HttpOnly cookies.

**Inspect the workflow**

| Tool | URL | What to inspect |
| --- | --- | --- |
| Kafka UI | <http://localhost:8082> | `irctc.notifications.v1` messages and notification consumer lag |
| RedisInsight | <http://localhost:8001> | OTP digest/cooldown, authentication sessions, and profile caches |
| pgAdmin | <http://localhost:8081> | `irctc_users`: `users` and `notification_outbox`; `irctc_notifications`: `processed_events`; `irctc_admin`: catalogue/schedule/coach/audit/outbox models |

A healthy signup produces one OTP email, one new user, one welcome event, and one welcome email. The DLQ should remain empty during a successful workflow. SMTP logs say `Email accepted by provider`; check the actual inbox to confirm receipt. Logs do not print OTPs or email contents.

To see Kafka queueing naturally, run `docker compose stop notificationservice`, request an OTP, then run `docker compose start notificationservice` within five minutes. The API should still return `202`, and the worker should deliver the queued email after restarting. When finished, run `docker compose down` from the repository root. This retains the named Docker volumes and existing accounts for the next start.



## Admin catalogue APIs

Use the [admin API guide](backend/adminservice/API.md) and [Postman collection](backend/adminservice/postman/IRCTC-Admin.postman_collection.json). Existing/new accounts default to `USER`. After registering and verifying an account, explicitly grant it access with `docker compose exec userservice node scripts/setRole.js --email "your@email.com" --role ADMIN`. Reverse with `--role USER`. Normal cookie login through port 3000 then works for admin endpoints. Current roles are read from userservice PostgreSQL on each admin request, independently of cached profile display data. Catalogue mutations commit audit/outbox records atomically and publish to the separate `irctc.catalog.v1` Kafka topic. No development account is promoted automatically.

## Elasticsearch search service

Search APIs are public through gateway port 3000: `GET /api/v1/search/stations?q=...`, `GET /api/v1/search/locations?q=...`, `GET /api/v1/search/trains?from=CODE&to=CODE&date=YYYY-MM-DD`, and `GET /api/v1/search/trains/:trainNumber`. Autocomplete tolerates small spelling errors; `/locations` includes city “All stations” selections. Train searches accept either station codes or city values from those suggestions, including city-to-city searches. Cities group by normalized city and state. The date is the local boarding date. Schedule results and their journey combinations have separate pagination. Rebuilding via `POST /api/v1/search/reindex` requires an ADMIN cookie. Search service has its own gateway circuit breaker and remains private on port 3004. See the [search guide](backend/searchservice/README.md) and [Postman collection](backend/searchservice/postman/IRCTC-Search.postman_collection.json).

The default stack pins Elasticsearch and Kibana to 9.6.0. Open Kibana at <http://localhost:5601>; Elasticsearch ports remain internal unless the host-development override is used. The dedicated `irctc_search` database tracks processed event IDs, projection state, and durable indexing jobs. `irctc-search-catalog-v1` consumes catalogue changes independently of notification delivery. Invalid events go to `irctc.search.dlq.v1`. Initial/periodic sync uses a separate private admin snapshot key, and index rebuilds preserve Kafka offsets and duplicate history. Search also consumes `irctc.inventory.v1` using group `irctc-search-inventory-v1`, projecting exact per-journey/class cached availability into its separate availability index. Inventory remains the live source of truth; Booking now reserves/confirms/releases exact seat segments through Inventory; live train position remains future work. See both service guides for freshness and recovery behavior.

Existing local `.env` files were preserved; searchservice has its own ignored database URL. Admin/search share a dedicated `CATALOG_SYNC_SECRET`; search/gateway share the existing gateway key. A persistent random `KIBANA_ENCRYPTION_KEY` belongs in root `.env`. This is a private-network local-development Elastic setup with loopback Kibana binding.

## Mock payments and tickets

Follow the [complete backend payment/booking workflow](backend/paymentservice/README.md) for the private Payment Service, admin fare setup, Postman mock success/failure, cancellation/refund, demo PNR tickets, and booking emails. Default `PAYMENT_MODE=MOCK` needs no Razorpay account or money. The React frontend supports mock payment and optional Razorpay Test Mode checkout. Checkout callback verification and signed webhooks share one PostgreSQL capture/outbox transaction, with Booking deduplicating Kafka results. [Import the Payment collection](backend/paymentservice/postman/IRCTC-Payment.postman_collection.json). Live train tracking remains deferred.
