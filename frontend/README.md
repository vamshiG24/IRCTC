# IRCTC Demo frontend

React and JavaScript, built with Vite. The visual theme uses warm ivory, forest green, locally bundled Manrope typography, original destination illustrations, and a procedural Three.js miniature railway. The hero train follows a track in real 3D, responds gently to the pointer, can be paused, respects reduced motion, and stops rendering when off-screen. Devices without WebGL receive a static illustration. No external 3D models or stock image requests are needed.

## Start developing

Start the existing backend from the repository root:

```powershell
docker compose up -d
```

In another terminal:

```powershell
cd E:\desktop\IRCTC\frontend
npm install
npm run dev
```

Open **http://localhost:5173**. Use `localhost` consistently for the frontend, API, and Google origin. The development server binds to IPv4 loopback; it does not expose the app to your LAN. Node.js 22.12+ is required by the Vite version used here.

The default Vite `/api` proxy forwards requests to `http://localhost:3000`. The browser uses relative URLs and HttpOnly cookies. Copy `.env.example` to `.env` only if you need to change the proxy target. Never place backend secrets, SMTP passwords, database URLs, gateway keys, or JWT signing keys in frontend variables. `VITE_` variables are public in the browser bundle.

The gateway and User Service must allow `FRONTEND_ORIGIN=http://localhost:5173` (already their default). If you use a different hostname or port, update the backend origins accordingly. Google Identity Services also requires `http://localhost:5173` in the Google client's **Authorized JavaScript origins**. The client ID and one-use nonce come from the backend challenge endpoint; no Google secret belongs in this app.

## Screens and real API connections

| Route           | Function                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/`             | Animated 3D railway, station search, destination inspiration                                                        |
| `/trains`       | Station/city autocomplete, train and journey search, class availability, time filters, sorting, pagination          |
| `/signup`       | First/last name, email/password, OTP request/verification, then password login                                      |
| `/login`        | Email/password or Google sign-in; returns to the requested protected screen                                         |
| `/admin/login`  | Separate administrator sign-in and account switching for Railway Studio                                             |
| `/admin/signup` | Invite-protected admin registration with email OTP verification, followed by admin sign-in                          |
| `/book`         | Current Inventory seat check, 1–6 travellers, idempotent reservation                                                |
| `/journeys`     | Owner's paginated booking history                                                                                   |
| `/journeys/:id` | Booking progress, hold countdown, mock/test checkout, PNR ticket, print/JSON download, cancellation/refund progress |
| `/account`      | Verified profile and sign-out                                                                                       |
| `/admin`        | Railway Studio for catalogue creation, version publication/archive, and immutable fare-rule creation                |
| `/help`         | Working booking guide and FAQ                                                                                       |

All API traffic goes through the gateway. The frontend never connects directly to individual services, Kafka, PostgreSQL, Redis, or Elasticsearch. Admin UI visibility uses the returned profile role; the gateway remains responsible for current authoritative role checks. Refresh and logout use the existing backend cookie paths. An expired access token triggers one shared refresh request and retries with the same booking idempotency key. A transient authentication outage does not erase the UI session.

Station suggestions come from `/search/locations`, including city “All stations” selections. Train results use the selected date and location values. Displayed search counts are explicitly cached; selecting a class loads `/inventory/seat-map` for that schedule, origin date, class and exact journey segment. Unknown availability is never presented as zero seats. Changing the sort or time filter only affects the returned page of journey options.

No pretend train data is substituted when the real API is unavailable or empty. The destination cards are inspiration and link to searches; they do not promise that a timetable exists. An administrator must create and publish valid train schedules and configure class fares before a real local booking can complete. See [backend setup and payment workflow](../backend/paymentservice/README.md).

On the booking page, add 1–6 travellers and choose one seat per traveller. The coach selector and clickable map distinguish Available, Selected, Locked (an unexpired payment hold), Booked and Not bookable, using text, icons and colours. Seat numbers and berth types come from the coach; grid positions are illustrative. The map refreshes every five seconds while visible, retains available selections, removes selections taken by another reservation and has a manual refresh button. A failed refresh blocks reservation until the map updates successfully. Selected seats are not locked until reservation is submitted.

The reservation request includes run, segment, class, passenger details and `requestedSeatIds` in traveller order. Inventory validates every chosen seat and atomically holds the complete selection or rejects it without substitutions. Counts and map statuses consider only overlapping segments; expired holds do not block selection. A through journey can show a seat booked on one part and locked on another. Prices and final assignments come from the backend. During an ambiguous network failure, a hashed request fingerprint including the selected IDs and its idempotency key remain in **sessionStorage** for a same-request retry; passenger details and tokens are not stored there. Once the reservation response arrives, that key is cleared.

Default payment mode is MOCK: no card fields or real charges. “Complete demo payment” calls the authenticated mock endpoint and waits for the booking state to confirm. A client success message never confirms a ticket by itself. Optional Razorpay Test Mode loads Checkout only when selected. Its success handler sends the returned order ID, payment ID, and signature to the authenticated `/api/v1/payments/bookings/<bookingId>/verify` endpoint. The backend checks the signature and fetches captured payment evidence from Razorpay. Callback and webhook share one database capture/outbox transaction, so either can arrive first without issuing a second success event. Pending capture or callback failure keeps the UI polling the booking; only backend confirmation displays a ticket. It requires genuine sandbox keys and a reachable webhook configured in the backend; the Razorpay and Google third-party flows have not been verified against a live account in frontend testing.

Tickets clearly identify the college demo and are not valid for travel. Print produces a clean ticket view; Download details saves the owner-authorized JSON ticket. No PDF generation endpoint or live train tracking is added.

## Railway Studio

Open **Admin login** in the navigation, footer, or traveller sign-in page, or go directly to **http://localhost:5173/admin/login**. Signed-out visitors to `/admin` are sent here. Use an existing ADMIN account with email/password or Google; an authenticated admin continues to Railway Studio. A regular account sees an access message with an explicit sign-out and account-switch button, and can continue using the traveller website. Visiting this page does not sign out an existing traveller automatically.

To create a new administrator, choose **Create admin account** on the admin login page or open **http://localhost:5173/admin/signup**. Enter first name, last name, email, a password of at least 15 characters, and the project owner's admin invite code. Request the email OTP, then verify it to create the ADMIN account. Continue to admin sign-in with those credentials. Admin registration uses email/password and OTP; Google sign-in remains available for existing accounts on the login page.

The owner configures `ADMIN_SIGNUP_INVITE_CODE` (32–256 characters) in `backend/userservice/.env`. Generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`, keep it private, and restart/recreate User Service after changing it. The blank example disables admin registration. Never put the invite into frontend environment variables, URLs, source code, or logs. Both OTP issuance and final account creation validate it on the backend and apply authentication rate limits. The invite can be used to create multiple administrators until the owner rotates or removes it.

Backend endpoints through the gateway are `POST /api/v1/auth/admin/signup/otp` with `{ email, inviteCode }`, and `POST /api/v1/auth/admin/signup` with `{ firstName, lastName, email, password, otp, inviteCode }`. Missing or incorrect invites return 403; an unconfigured invite returns 503. Admin signup never upgrades an existing email; an existing account can still be promoted using `scripts/setRole.js`.

Both sign-in pages use the same backend authentication and HttpOnly session cookies. There are no default admin credentials. Normal traveller signup always creates USER accounts, even if a client supplies a role. Sign in again after changing roles so the cached profile reflects the new role. The gateway enforces administrator permissions on all admin API requests. After changing backend code in a Docker setup, run `docker compose up -d --build` from the repository root; rebuild the optional `web` profile too if using the Docker frontend.

Create records in order: **stations → train → route → coach layout → composition → schedule → fare rule**. Routes have ordered stations and cumulative distances. Layouts define seats/berths. Compositions select published layouts. Schedules select published routes/compositions and set running days and arrival/departure minute offsets. First arrival and final departure may be blank. Publish valid drafts from the catalogue table. Changes become visible to Search and Inventory asynchronously.

Fare rules use integer paise and tax basis points; an empty effective time means now. They are project-defined fares, not official IRCTC tariffs. Existing fare versions are immutable. This UI supports creating/publishing/archiving catalogue versions; existing station/train edits and draft edits/deletes remain available through the backend API/Postman guide. Related-record selectors load the first 100 catalogue records, which is suitable for this college demo.

## Build and check

```powershell
npm run build
npm test
npm run preview
```

`npm test` covers shared refresh requests, preserved booking request keys, ambiguous write failures, expired-session clearing, transient outages, OTP cooldowns, and safe sign-in return paths. The production build code-splits the 3D scene and interior pages. Preview is at http://localhost:4173; use the development port for authenticated testing unless backend allowed origins are adjusted.

For a disposable **UI-only** walkthrough:

```powershell
npm run test:browser
```

Open http://localhost:5174. This separate fixture server uses only in-memory test data and never connects to your actual database, email provider, or payment provider. Test email: `alex@example.test`; password: `BrowserTestPassword123!`; OTP: `123456`. Test signup, autocomplete, multi-passenger reservation, payment success/decline, PNR display, cancellation/refund, admin station creation, and mobile navigation. Stop with Ctrl+C to discard the fixture state. The fixture code is outside the application and excluded from the Docker image.

The browser walkthrough was checked at desktop and mobile sizes. For the admin sign-in rejection and account-switch flow, use `traveller@example.test` with the same fixture password, then switch to `alex@example.test` for admin access. For the admin signup walkthrough, use the fixture-only invite `Browser-test-admin-invite-code-123456789` and OTP `123456`; these values do not grant access to the real backend. Automated tests use Node's test runner; the disposable browser harness is a manual walkthrough, not an automated Playwright suite.

## Optional Docker frontend

The `web` Compose profile serves the production build with Nginx on the same localhost:5173 URL:

```powershell
# Stop npm run dev first, so port 5173 is free.
docker compose --profile web up -d --build
```

Nginx proxies `/api/` to the private API Gateway, preserves cookie paths, handles React deep-link reloads, and caches only hashed static assets. The default Compose command keeps frontend optional, so backend-only and Vite development workflows continue to work. To go back to Vite, stop the Docker frontend with `docker compose --profile web stop frontend`, then `npm run dev` from this folder.

References: [Vite](https://vite.dev/guide/), [React Three Fiber](https://r3f.docs.pmnd.rs/getting-started/installation). Manrope is bundled from Fontsource; icons are from Lucide. The railway geometry and destination SVG illustrations are authored in this project.
