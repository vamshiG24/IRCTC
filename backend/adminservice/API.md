# Admin API and Kafka guide

Clients use the API gateway at `http://localhost:3000`. Adminservice listens on private port 3003; it is not published to the host. Import [the Postman collection](postman/IRCTC-Admin.postman_collection.json) for a complete login/create/publish workflow.

## Start and grant an administrator

```powershell
docker compose up -d --build
docker compose logs -f adminservice apigateway
```

User migrations add `User.role` with default `USER`; existing accounts stay normal users. Signup and Google login cannot choose an admin role. Register/verify an account using the existing signup flow first, then explicitly grant it access locally:

```powershell
docker compose exec userservice node scripts/setRole.js --email "your@email.com" --role ADMIN
```

Revoke access with the same command and `--role USER`. Host-run equivalent, from `backend/userservice`, is `npm run role:set -- --email "your@email.com" --role ADMIN` with the existing host-development database/Redis configuration.

Login with `POST /api/v1/auth/login` through the gateway. Postman's cookie jar keeps the existing HttpOnly access/refresh cookies. No new login or token format is required for admin access. `GET /api/v1/auth/me` and login responses include `role`.

The gateway validates the access JWT and Redis session, then reads the current verified account role through userservice's private `/internal/auth/authorization` endpoint. The lookup uses PostgreSQL, not cached profiles or JWT role claims. Role changes affect subsequent admin requests with an existing valid cookie. Deleted/unverified accounts are rejected. If authorization is unavailable the request fails closed with 503. The private endpoint is not routed to public clients.

The gateway replaces incoming identity headers and forwards a verified `ADMIN` assertion. Adminservice checks the gateway key/identity, without repeating JWT verification. Missing tokens produce 401; normal users produce 403. Do not send gateway keys or role headers from clients.

## Resources

All paths below start with `/api/v1/admin`.

| Resource | Path | Supported operations |
| --- | --- | --- |
| Stations | `/stations` | Create, list, get, update, deactivate |
| Trains | `/trains` | Create, list, get, update, deactivate |
| Routes | `/routes` | Create draft, list, get, update draft, publish, archive, delete unused draft |
| Coach layouts | `/coach-types` | Same version lifecycle, with seat/berth definitions |
| Train compositions | `/compositions` | Same version lifecycle, with coach arrangement |
| Schedules | `/schedules` | Same version lifecycle, with stop timings |

For every resource:

- `POST /resource` creates it and returns 201.
- `GET /resource` lists summary rows with pagination; `GET /resource/:id` returns the full configuration.
- `PATCH /resource/:id` changes allowed fields and requires `expectedRevision`.
- `DELETE /resource/:id` also requires `expectedRevision`. Stations/trains are deactivated. Only unused draft versions can be hard-deleted; their events retain a tombstone and audit history.
- Versioned resources additionally support `POST /resource/:id/publish` and `/archive`, with `{ "expectedRevision": 1 }`.

Response shape is `{ "data": ..., "meta": { "eventId": "..." } }`. The event ID confirms a committed outbox event, not completed Kafka delivery. Detail responses contain `revision` and an ETag. A stale `expectedRevision` or competing transaction returns 409; refetch before retrying. An unchanged operation returns `meta.unchanged` without another event. Published configuration is immutable; create a new numbered version when changing it.

List parameters: `page` (default 1), `limit` (default 20, maximum 100), and applicable filters. Stations/trains/routes/layouts support `q`; stations support `isActive=true|false`; trains/versioned resources support their own `status`; compositions/schedules support `trainId`; schedules additionally support `routeId`. Unknown filters/body fields are rejected. Lists contain summaries; fetch an individual resource for child definitions.

## Create bodies

Create stations and a train:

```json
{ "code": "DEMOA", "name": "Demo Station A", "city": "Demo City", "state": "Demo State", "timezone": "Asia/Kolkata" }
```

```json
{ "trainNumber": "12345", "name": "Demo Express", "trainType": "EXPRESS" }
```

Create a route using station IDs. Stops are ordered by sequence, which identifies an occurrence even when a station is revisited:

```json
{
  "routeCode": "DEMO-A-B", "name": "Demo route", "version": 1,
  "stops": [
    { "stationId": "<station-a-id>", "stopSequence": 1, "distanceFromOriginMeters": 0 },
    { "stationId": "<station-b-id>", "stopSequence": 2, "distanceFromOriginMeters": 150000 }
  ]
}
```

Create a coach layout, then publish it:

```json
{
  "code": "DEMO-SL", "name": "Demo sleeper layout", "classCode": "SL", "layoutVersion": 1,
  "seats": [
    { "seatNumber": "1", "seatType": "LOWER", "isBookable": true },
    { "seatNumber": "2", "seatType": "UPPER", "isBookable": true }
  ]
}
```

Create a train composition using the layout ID, then publish it:

```json
{
  "trainId": "<train-id>", "version": 1,
  "coaches": [{ "coachTypeId": "<layout-id>", "coachCode": "S1", "position": 1 }]
}
```

Publish the route and create a schedule. `routeStopId` comes from the route response's `stops` array:

```json
{
  "trainId": "<train-id>", "routeId": "<route-id>", "compositionId": "<composition-id>", "version": 1,
  "runningDays": ["MONDAY", "WEDNESDAY", "FRIDAY"],
  "originDepartureTime": "23:30", "validFrom": "2030-01-01", "validUntil": "2030-12-31",
  "timings": [
    { "routeStopId": "<origin-stop-id>", "arrivalOffsetMinutes": null, "departureOffsetMinutes": 0 },
    { "routeStopId": "<destination-stop-id>", "arrivalOffsetMinutes": 90, "departureOffsetMinutes": null }
  ]
}
```

Publish the schedule using its current revision. This example arrives at 01:00 the next day. Running days and validity dates are based on origin departure; `validUntil` is inclusive and may be null for no end date. Inputs accept `HH:mm` or `HH:mm:ss`; responses return `HH:mm:ss`.

Patch bodies contain only changed fields plus `expectedRevision`. Child arrays (`stops`, `seats`, `coaches`, `timings`) replace the entire draft collection. Child-only edits also advance the parent revision. A route already referenced by a schedule cannot have its stop collection replaced; create a new route version. Changing a draft schedule's route requires replacement timings. Identity/version fields such as trainId on a composition/schedule or routeCode on a route cannot be changed by PATCH.

Drafts may be incomplete. Publication enforces the database rules in the [model guide](README.md), plus active stations. Invalid requests return 400, unique/reference/immutability/revision conflicts return 409, and invalid publication configuration returns 422. Bodies are limited to 64 KiB. Routes/schedules support up to 200 stops/timings, layouts up to 160 seat definitions, and compositions up to 30 coaches. Publication records definitions, not live seat availability or train tracking.

## Kafka delivery

Mutations save the resource, append-only audit entry, and outbox event in the same serializable PostgreSQL transaction. The API remains able to commit changes while Kafka is temporarily unavailable; its worker retries durable pending events with backoff up to 60 seconds.

The topic is **`irctc.catalog.v1`**, with three partitions and seven-day retention in local Compose. It is separate from email notification topics. Keys are `ENTITY_TYPE:entityId`, so updates for one entity use the same partition. The publisher uses broker acknowledgements and an idempotent producer. Row locks prevent simultaneous publication of the same outbox row, and pending earlier revisions block later revisions of that entity. Other entities can continue publishing.

Event envelope:

```json
{
  "id": "<stable-event-id>", "version": 1, "type": "train.schedule.published", "occurredAt": "<ISO timestamp>",
  "aggregate": { "type": "SCHEDULE", "id": "<schedule-id>", "version": 2 },
  "data": { "id": "<schedule-id>", "revision": 2, "status": "PUBLISHED" }
}
```

Actual `data` contains the full resource snapshot. Schedule snapshots include train, route/station occurrences, timetable, and a composition with a deduplicated list of coach layouts/seat templates. Class codes use `SL`, `3A`, etc. Events are capped below Kafka's default message-size boundary; an oversized snapshot rolls back the mutation with 422. No client tokens, user emails, or bootstrap credentials enter these events.

Event families are `station.*`, `train.*`, `route.*`, `coach.type.*`, `train.composition.*`, and `train.schedule.*`, with applicable `created`, `updated`, `published`, `archived`, `deactivated`, and `deleted` suffixes. Search/inventory must ignore drafts for live search/run creation, deduplicate event IDs, and apply increasing entity revisions. Configuration version and event revision are separate values. There is no global ordering between different entities.

Delivery is at least once. If Kafka accepts an event but its acknowledgement or PostgreSQL completion write is lost, the same event ID can be published again. Consumer deduplication is required. Search and inventory consumers are not implemented in this step; a future initial indexing/backfill path must account for finite Kafka retention.

Inspect messages at `http://localhost:8082`. In pgAdmin, select `irctc_admin`:

```sql
SELECT event_id, event_type, entity_id, entity_version, attempts, published_at, next_attempt_at
FROM admin_outbox_events
ORDER BY occurred_at DESC;
```

`published_at` means acknowledged by Kafka, not processed by a downstream consumer. The `/ready` endpoint checks PostgreSQL; Kafka delivery failures remain in the outbox instead of preventing catalogue writes. The gateway has separate circuit breakers for userservice and adminservice.

## Verification

The integration suite tests real gateway cookie login, current-role authorization/revocation, forged-header rejection, the complete catalogue publication workflow, optimistic concurrency, atomic audit/outbox writes, actual Kafka delivery with disposable topics, retry ordering, concurrent publishers, and ambiguous-ack replay. Existing user, notification, and gateway tests also run against isolated infrastructure state. No test sends email or promotes a development account.

## Private search bootstrap

Searchservice now consumes catalogue events. It can bootstrap/recover beyond Kafka retention using `GET /internal/catalog/snapshot?resource=stations|trains|schedules&cursor=<uuid>&limit=10`. This endpoint is private and authenticates a separate `X-Catalog-Sync-Key` against `CATALOG_SYNC_SECRET`; it is not allowlisted by the public gateway. Pages are size-bounded, use deterministic snapshot event IDs and entity revisions, and contain current states including inactive/archived entries. Inventoryservice remains future work.
