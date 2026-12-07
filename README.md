# IRCTC

Railway reservation project using JavaScript and Node.js for the backend.

- `frontend/`: placeholder for the frontend.
- `backend/`: contains independent microservices. Each service owns its Node.js package and dependencies.
- `backend/userservice/`: Express server with Helmet and cookie-parser.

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

The root `.env` supplies Docker Compose settings. `backend/userservice/.env` supplies the Node.js service settings. Both files are ignored by Git. The bind address and host ports are configurable; the template binds to the local computer only. Start the Node.js service separately.

Keep the Compose project name `irctc` stable. Compose uses it to identify this project's containers and named volumes. Renaming it creates a separate stack and data volumes; an older running stack can then occupy the same published ports. Run `docker compose` commands from this project root to manage the existing stack.

| Service | Host endpoint with template settings | Data volume |
| --- | --- | --- |
| Redis Stack | `localhost:6379` | `redis_data` |
| RedisInsight (bundled in Redis Stack) | <http://localhost:8001> | Runs in the Redis container |
| PostgreSQL | `localhost:5432` | `postgres_data` |
| pgAdmin | <http://localhost:5050> | `pgadmin_data` |

Set these values in `backend/userservice/.env`, substituting the Redis and PostgreSQL passwords chosen in the root `.env`:

```dotenv
REDIS_URL=redis://:YOUR_URL_ENCODED_REDIS_PASSWORD@localhost:6379
DATABASE_URL=postgresql://irctc_user:YOUR_URL_ENCODED_PASSWORD@localhost:5432/irctc_users?schema=public
```

If you change database names, usernames, or published ports in the root `.env`, update the service URLs to match. URL-encode special characters in passwords when building connection URLs. Choose a Redis password without spaces because Redis Stack passes `REDIS_ARGS` as command arguments.

Log in to pgAdmin with `PGADMIN_DEFAULT_EMAIL` and `PGADMIN_DEFAULT_PASSWORD`. Register a server using host `postgres`, port `5432`, maintenance database `irctc_users`, username `irctc_user`, and the PostgreSQL password from the root `.env`. Inside Docker, pgAdmin connects using the Compose service name, rather than the host's published port.

The `redis` service uses `redis/redis-stack`, which includes both the Redis server and RedisInsight, following the [official Redis Stack Docker setup](https://redis.io/docs/latest/operate/oss_and_stack/install/archive/install-stack/docker/). The same container publishes `6379:6379` for Redis and `8001:8001` for the GUI. Open <http://localhost:8001> and connect using host `redis`, port `6379`, and `REDIS_PASSWORD` from the root `.env`. The GUI's host port can be changed with `REDISINSIGHT_PORT`. Redis persistence is enabled with AOF and the `redis_data` volume.

After replacing the previous separate RedisInsight service, apply the updated Compose file with `docker compose up -d --remove-orphans`.

Check Redis and PostgreSQL:

```powershell
docker compose exec redis redis-cli ping
docker compose exec postgres sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Stop the infrastructure with `docker compose down`; named volumes retain the data. PostgreSQL initialization credentials are applied when its data volume is first created. Changing the `.env` password later does not change an existing database user's password. If an earlier standalone Redis container is already using the chosen port, stop that container or choose another `REDIS_PORT` before starting Compose.

Volume locations and container settings follow the official [PostgreSQL image](https://hub.docker.com/_/postgres), [pgAdmin container](https://www.pgadmin.org/docs/pgadmin4/9.18/container_deployment.html), and [Redis Docker](https://redis.io/tutorials/operate/orchestration/docker/) documentation.

## User service

Start the user service:

```sh
cd backend/userservice
npm start
```

Use `npm run dev` to start Nodemon for automatic restarts during development. The server runs at http://localhost:3001, with a health endpoint at `/health`.

The user service loads `backend/userservice/.env` through `config/index.js`. Copy `.env.example` to `.env` when setting up another checkout. Supported settings are `PORT` (default `3001`), `NODE_ENV` (default `development`), and `LOG_LEVEL` (default `info`). Existing environment variables take priority over `.env` values.

`config/logger.js` provides the shared Winston logger. Startup, request, and error logs are written to the console as JSON with a timestamp and service name.

`config/redis.js` exports `redisClient` and `connectRedis()`. Set `REDIS_URL` in the service `.env` to a reachable Redis server. The address is read only from the environment, with no hardcoded fallback. `.env` is excluded from Git. Importing the module does not open a connection. Call and await `connectRedis()` before using the client, and handle connection failures. Connection attempts time out after five seconds; automatic reconnection is disabled, and the caller can explicitly retry. Close the client with `await redisClient.close()` when finished.

The HTTP server waits for Redis to connect during startup. The terminal logs `Redis connection successful`, followed by `User service running at http://localhost:<PORT>`. If Redis cannot connect, startup logs an error and exits. A Redis server must be provided separately.

`config/prisma.js` exports a PostgreSQL Prisma Client singleton. Set `DATABASE_URL` in the service `.env`, using `.env.example` as a template. The client is cached on `globalThis` so repeated imports and module reloads share one client and connection pool per process. Import it with `const prisma = require('./config/prisma')`; Prisma connects when first used. Do not disconnect it after each request. Use `await prisma.$disconnect()` during application shutdown or at the end of a standalone script.

Run `npm run prisma:generate` after changing `prisma/schema.prisma`, and `npm run prisma:validate` to validate the schema. The `User` model maps to the `users` table and includes a UUID, first name, last name, unique email, optional password hash, email verification flag, and creation/update timestamps. A null password hash allows for future Google authentication; password-based signup must still require a password and store its hash. Normalize emails with the same lowercase-and-trim rule used by the OTP helpers before storing or querying them. Set `isEmailVerified` only after successful server-side verification. OTP records remain in Redis.

The initial `init_users` migration creates the `users` table and its unique email index, with a nullable password hash for future Google authentication. It has been applied to the local development database. For another database, run `npx prisma migrate deploy` from `backend/userservice` to apply the checked-in migrations, then run `npm run prisma:generate`. For future development schema changes, create a migration with `npx prisma migrate dev --name <change_name>`. The HTTP server does not yet require PostgreSQL during startup.

This JavaScript/CommonJS service uses the supported `prisma-client-js` generator with Prisma 7 and the PostgreSQL driver adapter. This generator is deprecated; the newer `prisma-client` generator outputs TypeScript and requires a different build setup.

## Signup email OTP helpers

`backend/userservice/utils/email.js` exports `sendOtp(email)` and `verifyOtp(email, otp)` for signup verification, plus the shared `normalizeEmail(email)` helper. The signup controller calls these helpers from the authentication routes below.

Emails are sent through Gmail SMTP with Nodemailer. Set `GMAIL_USER` to your Gmail address, `GMAIL_APP_PASSWORD` to a Google App Password, and optionally `EMAIL_FROM_NAME` in `backend/userservice/.env`. Enable Google 2-Step Verification and create an [App Password](https://support.google.com/accounts/answer/185833) named `IRCTC`; use that generated password for SMTP. Some Google accounts restrict App Password availability. Spaces in a copied App Password are removed by the config loader.

```dotenv
GMAIL_USER=your-address@gmail.com
GMAIL_APP_PASSWORD=your_google_app_password
EMAIL_FROM_NAME=IRCTC Demo
```

Nodemon watches `.env` as well as application files and reloads the server when they change. Restart `npm run dev` after changing `nodemon.json` so the watcher reads its new settings. When running with `npm start`, restart manually after environment changes. `config/mailer.js` exports the shared Nodemailer transporter with connection and socket timeouts. It sends from the authenticated Gmail address. Gmail SMTP is suitable for this learning project and subject to Google's sending limits and login checks; see the [Nodemailer Gmail guide](https://nodemailer.com/guides/using-gmail).

`OTP_SECRET` is a separate server secret used to protect stored OTP digests; generate at least 32 random characters and share it between instances of this service. Local setup includes a generated secret in the ignored service `.env`.

```javascript
const { sendOtp, verifyOtp } = require('./utils/email');

await sendOtp(email); // Resolves to { expiresIn: 300 }; never returns the code.
const verified = await verifyOtp(email, otp); // OTP must be a six-digit string.
```

Codes expire after five minutes. Redis stores an HMAC digest instead of the plaintext code. A correct verification consumes the code atomically, and five wrong attempts invalidate it. Sending again requires a 60-second cooldown. Invalid, expired, consumed, and locked codes return `false`. Bad email input throws a `400` error; sending too soon throws `429` with `retryAfter`; missing configuration throws `503`; failed SMTP delivery throws `502` and clears that request's reserved code. SMTP acceptance does not guarantee inbox delivery.

The signup controller checks `verifyOtp()` before creating the account in its server-side flow. A separate successful verification response is not a reusable proof of verification for another request.

Run `npm run test:otp` from `backend/userservice` with Redis available. The integration tests use unique temporary Redis keys, clean them up, and mock Nodemailer's `sendMail()` so no real emails are sent.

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

Run `npm run test:auth` with PostgreSQL and Redis available. These tests exercise the handlers through HTTP, hash and verify real passwords, and clean up only their uniquely named test users and Redis keys. SMTP sending is mocked, so no live emails are sent.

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

Redis stores one `userservice:session:<sessionId>` record per login, containing the user ID and a SHA-256 hash of the current refresh token. Refresh atomically replaces that hash and renews the seven-day session lifetime. Replaying a previously rotated, signed refresh token revokes that entire session. Serialize frontend refresh requests: simultaneous use of one refresh token is treated as reuse and requires a new login. Existing access tokens otherwise remain valid until expiry while their Redis session is active. Logout and refresh-token replay revoke access immediately for subsequent requests through `requireAuth`; Redis must be available for protected requests. Separate logins have independent sessions.

Login allows 20 requests per IP per 15 minutes; refresh and logout each allow 60. No PostgreSQL schema changes are required for sessions.

In Postman, send `POST http://localhost:3001/api/v1/auth/login` with a registered user's credentials:

```json
{
  "email": "person@example.com",
  "password": "a long unique password"
}
```

Postman stores the response cookies in its cookie jar. Keep cookies enabled and use the same hostname for `GET /api/v1/auth/me`, `POST /api/v1/auth/refresh`, and `POST /api/v1/auth/logout`. Refresh and logout need no JSON body. Inspect cookies through Postman's Cookies control. For the browser frontend, include cookies explicitly:

```javascript
await fetch('http://localhost:3001/api/v1/auth/login', {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
```

Run `npm run test:login` for cookie/token integration tests, or `npm test` for all signup, OTP, and login tests. Tests use temporary database users and Redis sessions and clean up their own data; SMTP is mocked where used. Token and cookie APIs follow the [jsonwebtoken documentation](https://github.com/auth0/node-jsonwebtoken) and [Express cookie API](https://expressjs.com/en/5x/api.html#res.cookie).

## Google Identity Services sign-in

This integration uses the GIS Sign in with Google JavaScript button and a backend ID-token verification endpoint. Google's official `google-auth-library` checks the signature, issuer, expiry, and configured client audience. A five-minute, one-use Redis challenge and HTTP-only browser cookie bind the ID token's nonce to the browser. Only successfully verified credentials can create an account or issue the application's existing access/refresh cookies. Google account identity is stored in the optional unique `User.googleId` field using Google's stable `sub` value. The `add_google_identity` migration has been applied locally.

Set up a Web application OAuth client in Google Cloud / Google Auth Platform, following the [official GIS setup guide](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid). Configure branding and the audience; if using External/Testing, add the Google accounts you will test with. For the included backend-hosted test page, add these Authorized JavaScript origins:

```text
http://localhost
http://localhost:3001
```

If a future frontend runs on `http://localhost:5173`, add that origin too. This implementation uses the GIS popup JavaScript callback and sends the credential using fetch. It requires `GOOGLE_CLIENT_ID`; no authorization-code redirect URI or Google client secret is used for this flow. The Gmail App Password used for OTP email sending is separate.

Add your web client ID to `backend/userservice/.env`:

```dotenv
GOOGLE_CLIENT_ID=your_web_client_id.apps.googleusercontent.com
```

Start the infrastructure with `docker compose up -d`, run `npm run dev` in `backend/userservice`, and open <http://localhost:3001/auth/google-test>. The development-only page loads the official GIS SDK, fetches a challenge, initializes the button with its nonce, and submits the ID token as `credential`. It provides one Continue with Google button, email/password sign-in, missing-name completion for new users, checking `/me`, and logout. Google tokens are kept in page memory only. The page and assets are not served when `NODE_ENV=production`.

| Method | Route under `/api/v1/auth` | Purpose |
| --- | --- | --- |
| GET | `/google/challenge` | Return the public client ID and nonce; set the challenge cookie |
| POST | `/google` | Verify `{ "credential": "<Google ID token>" }`, match an existing account or create one, and sign in |

The frontend must pass `credentials: 'include'` to both the challenge request and credential submission. Pass the returned nonce to `google.accounts.id.initialize`, then send its callback's `response.credential` to the backend. Direct GIS form/redirect posts using `g_csrf_token` are not this integration's input flow; our callback-based flow requires its own browser challenge cookie and nonce. The backend never trusts a submitted email, Google ID, or verification flag in place of Google's verified token. See [Google's server verification guide](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token).

New Google-only users receive `passwordHash: null`. Gmail and verified Google Workspace identities can create verified accounts directly. If the verified Google email matches an existing verified account with no Google identity, the same endpoint attaches `googleId` and signs in to that account. The user ID, profile names, and password hash are preserved; both sign-in methods continue to work. The endpoint returns `201` for a new account and `200` for an existing account. Missing or overlong Google names on a new account return `422`; the same unconsumed challenge can be retried with valid `firstName` and `lastName`. Returning users are found by `googleId`; their local email is not overwritten automatically when Google's email changes.

Automatic matching requires a verified Google email for which Google is authoritative: Gmail, or a Google Workspace identity with the signed `hd` claim. A non-Google-hosted address cannot automatically create or attach an identity even when `email_verified` is true; use email/password signup and sign-in for those addresses. Existing unverified local accounts return `403`, and an email already bound to a different Google identity returns `409`. Conditional updates and database unique indexes protect simultaneous sign-ins. The separate `/google/link` and `/google/link/challenge` routes and link mode have been removed. Browser and Postman cookie jars are separate; use the page's Check /me button to verify the browser session.

Google challenge requests allow 30 requests per IP per 15 minutes, and Google sign-in allows 20. Challenges are consumed atomically, and a new challenge invalidates the previous challenge cookie's record. Complete one Google flow at a time per browser.

Run `npm run test:google` for Google integration tests, or `npm test` for the full suite. Google certificate retrieval is replaced with local RSA public keys in tests; Google's SDK performs real signature, issuer, audience, and expiry validation on locally signed test tokens. Tests use only temporary database users and Redis state. Live Google sign-in requires your configured client ID and a browser interaction.


