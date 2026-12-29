# IRCTC API gateway

The client entry point is `http://localhost:3000`. Authentication requests are forwarded to userservice; email delivery continues through Kafka and the notification worker.

```text
Browser / Postman → API gateway :3000 → User service :3001
                                             ↓
                                           Kafka → Notification service → Gmail
```

## Start locally

From the repository root, run:

```powershell
cd E:\desktop\IRCTC
docker compose up -d --build
docker compose logs -f apigateway
```

Compose now runs the gateway, userservice, notificationservice, migrations, and infrastructure. Only gateway application port 3000 is published. It calls `http://userservice:3001` over Docker networking. Userservice requires the gateway key. For host-run debugging, use the `compose.host.yaml` workflow in the root README.

The ignored local `.env` was initialized using the existing Redis URL and userservice access-token verification secret. A separate random `GATEWAY_SHARED_SECRET` was configured in both services. No account or notification data is created by setup.

On another checkout, copy `.env.example` to `.env`; set `REDIS_URL`, copy userservice's `ACCESS_TOKEN_SECRET`, and generate a separate gateway shared secret of at least 32 characters in both files. The gateway does not need `REFRESH_TOKEN_SECRET`, database credentials, Gmail credentials, or Kafka credentials. Recreate the affected containers after changing environment settings.

## Routes and authentication

| Method | Gateway URL path | Access |
| --- | --- | --- |
| POST | `/api/v1/auth/signup/otp` | Public; userservice queues OTP |
| POST | `/api/v1/auth/signup` | Public; userservice verifies OTP and creates account |
| POST | `/api/v1/auth/login` | Public; userservice verifies password and creates session |
| GET | `/api/v1/auth/google/challenge` | Public; userservice creates browser challenge |
| POST | `/api/v1/auth/google` | Public; userservice verifies Google ID token |
| GET | `/api/v1/auth/me` | Gateway access-token and Redis-session validation, then userservice validation |
| POST | `/api/v1/auth/refresh` | Does not require an unexpired access token; userservice verifies and rotates refresh cookie |
| POST | `/api/v1/auth/logout` | Idempotent; userservice revokes the presented session and clears cookies |

The gateway accepts `accessToken` from the HTTP-only cookie and verifies HS256, issuer `irctc-userservice`, audience `irctc-api`, expiration, access-token type, and UUID user/session/token IDs. It checks that `userservice:session:<sid>` exists and belongs to the same user before forwarding `/me`. Missing/revoked sessions return `401`; Redis failures return `503`. Session and profile state continue to be owned by userservice. Access JWT/session verification lives only in the gateway. Before proxying a protected request it sets `X-User-ID` and `X-Session-ID` from verified claims, replacing any client-supplied identity. Userservice authenticates `X-Gateway-Key` with a timing-safe comparison and reads these IDs using the shared `createGatewayContext` / `requireGatewayUser` middleware. Missing gateway identity is rejected even in host development; use gateway port 3000 for protected requests. Future HTTP services can reuse this shared middleware without JWT verification code. Userservice retains password/Google/OTP authentication, token issuance, refresh-token verification/rotation, and session revocation. Logout optionally validates access at the gateway so access-only logout still revokes its session; an expired access cookie can still log out using its refresh cookie.

Only explicitly listed paths/methods are forwarded. Unknown routes, the removed Google link routes, and notification HTTP routes return `404`. Add future protected service routes explicitly with authentication middleware.

Cookies and `Set-Cookie` arrays are passed through with their original paths and flags. Access cookies last 15 minutes, refresh cookies last 7 days, and the user profile cache lasts 12 hours. Browser fetch calls must use `credentials: 'include'`. Use `localhost` consistently in Postman; cookies belong to a hostname and path, not a port.

In development, `/auth/google-test` and its known assets are proxied to userservice. Add **`http://localhost:3000`** to your Google web client's **Authorized JavaScript origins** before testing the button through the gateway. The existing GIS popup flow needs no authorization-code redirect URI. The test page is not routed when the gateway runs in production.

## Circuit breaker and proxy

`services/userServiceProxy.js` uses Node HTTP(S) connections and [Opossum](https://github.com/nodeshift/opossum). There is one breaker for the current HTTP upstream, userservice. The gateway waits for the full bounded response so it can count server failures before responding.

| Setting | Default |
| --- | --- |
| Request deadline | 15 seconds |
| Maximum concurrent upstream calls | 100 |
| Failure-rate threshold | Above 50% |
| Minimum requests before opening | 5 |
| Rolling measurement window | 10 seconds |
| Open-circuit cooldown | 10 seconds |
| Maximum request body | 64 KB |
| Maximum upstream response | 2 MB |

Connection failures, response interruptions, deadlines, oversized upstream responses, and HTTP `5xx` count as failures. Ordinary `4xx`, including invalid login credentials and validation errors, are handled responses and do not count as failures. Client cancellation is excluded from the failure count.

When closed, requests flow normally. When open, requests fail fast with `503` and `Retry-After`. After the cooldown, a half-open state permits one recovery request; success closes the breaker and failure opens it again. Excess concurrent upstream calls return `503`. Unreachable upstream connections return `502`, and request deadlines return `504`. Existing downstream HTTP errors retain their status and response body.

Requests are not automatically retried. A timed-out write may still have completed in userservice; check the resulting account/session state before manually repeating it. Client disconnects abort their upstream request. Connections are reused, and shutdown drains requests before closing the breaker, connection agent, and Redis.

## Request protection and tracing

Helmet supplies security headers. Credentialed CORS permits the configured frontend and gateway origins. Origin checks reject untrusted browser origins and cross-site unsafe requests without an Origin header. The gateway passes Google page CSP/COOP headers through so popup communication continues to work.

Redis-backed limits default to 120 requests per client IP per minute and a separate 30 requests per IP per 15 minutes across login/signup/Google entry routes. Refresh/logout use the global gateway budget and their existing userservice limits. Health endpoints are excluded. Counters use `apigateway:rate-limit:`; counters and sessions fail closed when Redis is unavailable.

Client-supplied identity/internal-auth headers are removed. The gateway generates and forwards `X-Request-ID`, adds its shared internal gateway key, and constructs forwarding headers from the actual client connection. Userservice accepts forwarding headers only when the gateway key matches. Its proxy trust defaults to loopback for local host-to-host operation, allowing its existing rate limits to use the forwarded client IP. Direct development requests have untrusted forwarding headers stripped. Request IDs appear in gateway and trusted userservice request logs; bodies, cookies, tokens, query parameters, and secrets are excluded from those request logs.

The gateway's `TRUST_PROXY` is empty by default. Docker Compose sets it to the frontend nginx's fixed address on the `web` network, so visitors get separate rate limits. If that subnet clashes with yours, set `WEB_SUBNET` and `FRONTEND_PROXY_IP` together in the root `.env`. If an actual reverse proxy/load balancer is introduced, configure its exact trusted addresses/ranges. Configure `GATEWAY_TRUSTED_PROXY` in userservice for the gateway's network when moving it off the local host.

For deployment, expose the gateway and keep backend services on a private network. Set `REQUIRE_GATEWAY=true` in userservice to enforce the shared gateway key; production defaults to requiring it unless explicitly overridden. The development `.env.example` explicitly uses `false` to preserve direct debugging access. Public HTTPS and matching production cookie settings are required. This gateway implements authentication for the current schema; role/permission policies should be added with the corresponding domain models.

## Health and testing

- `GET /health`: gateway process liveness.
- `GET /ready`: checks Redis, circuit state, and a short userservice `/health` probe. The health probe does not alter the application circuit's failure statistics; an available half-open gateway allows the next real recovery request.

In Postman, use your existing bodies with the new base URL:

```text
POST http://localhost:3000/api/v1/auth/signup/otp
POST http://localhost:3000/api/v1/auth/signup
POST http://localhost:3000/api/v1/auth/login
GET  http://localhost:3000/api/v1/auth/me
POST http://localhost:3000/api/v1/auth/refresh
POST http://localhost:3000/api/v1/auth/logout
```

Run `npm test` with Redis available and userservice dependencies installed. The real-authentication test additionally needs PostgreSQL through `DATABASE_URL`; it creates a uniquely named account, does not publish notification events, and cleans up its account/cache/session records. Set `DATABASE_URL` to a separate migrated test database to isolate test accounts from development. Tests cover proxy bodies/cookies, token validation, revocation, origin/IP spoofing, rate limits, bounded requests, circuit opening/recovery, and real userservice login/refresh/logout. SMTP is never invoked.

## Admin service

Admin routes under `/api/v1/admin` are allowlisted for stations, trains, routes, schedules, coach-types, and compositions. The gateway validates JWT/session identity, queries userservice’s private authorization endpoint for the current database role, and forwards only verified `ADMIN` identity. Client role headers/claims are ignored. Missing authentication returns 401, normal users 403, and unavailable role authorization 503. Userservice owns roles; the gateway has no direct database access. Role revocation affects subsequent requests without token expiry.

`ADMIN_SERVICE_URL` defaults to `http://localhost:3003`; Compose sets `http://adminservice:3003`. Adminservice uses an independent circuit breaker; readiness checks both upstream services. Port 3003 stays private. See the [admin API guide](../adminservice/API.md) for role bootstrap, endpoints, and Postman requests.

## Search service

Inventory runs privately at `INVENTORY_SERVICE_URL` (host default `http://localhost:3005`, Compose `http://inventoryservice:3005`). Public, rate-limited reads are `GET /api/v1/inventory/availability`, `/runs/:id`, and `/runs/:id/availability`. `POST /api/v1/inventory/runs/:id/cancel` requires the same live ADMIN role authorization as catalogue writes. Inventory has a separate circuit breaker/readiness check and trusts gateway identity without duplicating access-token verification. See the [inventory guide](../inventoryservice/README.md).

`SEARCH_SERVICE_URL` defaults to `http://localhost:3004`; Compose uses `http://searchservice:3004`. GET station autocomplete (`/stations`), combined station/city suggestions (`/locations`), train search (`/trains`), and train details under `/api/v1/search` are public but rate-limited. Suggestions tolerate small spelling errors; train search accepts station codes or city selection values from autocomplete. POST `/api/v1/search/reindex` reuses the same current-role ADMIN authorization middleware as admin APIs. Search has an independent circuit breaker; gateway readiness checks its `/ready` endpoint. Its private service verifies the gateway key but does not repeat JWT verification. See the [search guide](../searchservice/README.md).

## Booking service

`BOOKING_SERVICE_URL` defaults to localhost:3006; Compose uses bookingservice:3006. GET/POST `/api/v1/bookings`, GET `/api/v1/bookings/:id`, and POST `/api/v1/bookings/:id/cancel` require a valid access token and active session at the gateway. The gateway forwards `Idempotency-Key` and trusted user identity; Booking enforces row ownership without repeating JWT verification. Booking has its own circuit breaker and readiness check. Internal Inventory hold and payment-success routes are not publicly exposed. See the [Booking guide](../bookingservice/README.md).

Payment Service runs privately on port 3007 with its own gateway circuit. Authenticated owner routes: `GET /api/v1/payments/bookings/:id`, `POST /api/v1/payments/bookings/:id/mock`, and `POST /api/v1/payments/bookings/:id/verify`. Checkout verification forwards Razorpay's returned order ID, payment ID, and signature; Payment checks ownership, the server-stored order, signature, and captured provider evidence. The separate provider webhook is `POST /api/v1/payments/webhooks/razorpay` (no user cookie; raw bytes and Razorpay signature/event-ID headers preserved for provider verification). Both verified paths share Payment's transaction and success outbox entry, preventing a second confirmation. Current ADMIN authorization is required for `POST /api/v1/payments/admin/reconcile` and `GET/POST /api/v1/bookings/fares`. Owner-only `GET /api/v1/bookings/:id/ticket` returns a confirmed demo ticket. Internal contact and Inventory hold routes remain outside the public allowlist.
