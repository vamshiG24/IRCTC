# Search service

This service owns train/station search. It runs on private port 3004 behind gateway port 3000, consumes `irctc.catalog.v1`, and queries Elasticsearch. Admin remains the catalogue source of truth. Inventory owns live availability and seat allocation; this service displays cached journey/class counts from inventory events. Public hold/booking APIs, delays, and current train position are separate work.

## Quick start

From the repository root:

```powershell
docker compose up -d --build
docker compose logs -f searchservice
```

The stack includes matching Elasticsearch/Kibana 9.6.0 versions and the pinned 9.6.0 JavaScript client. Kibana is at **http://localhost:5601**. Elasticsearch ports 9200/9300 and searchservice port 3004 remain private in the default stack. Kibana is a loopback-only development GUI; Elastic security is disabled only for this local, private-network setup. A secured deployment can use `ELASTICSEARCH_API_KEY` and a secured `ELASTICSEARCH_URL`.

Configuration lives in this service's ignored `.env`. The setup created independent database credentials and a shared `CATALOG_SYNC_SECRET` with adminservice; it preserved existing environment files and accounts. Root `.env` has a persistent `KIBANA_ENCRYPTION_KEY`. For another checkout, copy the examples, choose independent database credentials, generate a random sync secret of at least 32 characters in both admin/search service files, copy the gateway shared secret, and configure a persistent random Kibana key in root `.env`. Elasticsearch uses a named volume. Existing PostgreSQL hosts a separate `irctc_search` database/role, created by the one-shot `searchservice-migrate` job.

For host-run development, use the existing `compose.host.yaml` workflow. Its override publishes Elasticsearch at localhost:9200. Stop containerized Node services before running their `npm run dev` commands to avoid duplicate workers and host-port conflicts. The default full-Docker workflow is recommended.

## Public APIs

No login is required for these GET routes through the gateway. Its global rate limits still apply. Direct calls to searchservice without the trusted gateway key are rejected. Elasticsearch DSL and internal indices are never exposed through these APIs.

| Method | Gateway route | Purpose |
| --- | --- | --- |
| GET | `/api/v1/search/stations?q=HYD&limit=10` | Station code/name/city autocomplete with typo tolerance |
| GET | `/api/v1/search/locations?q=Hydrabad&limit=10` | Station suggestions plus city “All stations” selections |
| GET | `/api/v1/search/trains?from=HYB&to=NDLS&date=2030-01-07` | Search published timetables for a boarding date |
| GET | `/api/v1/search/trains/:trainNumber` | Active train metadata |
| POST | `/api/v1/search/reindex` | Queue index rebuild; requires a current ADMIN role |

Train-search fields: `from`, `to`, `date`, optional `classCode` (`SL`, `3A`, `2A`, `1A`, `CC`, `2S`, `EC`, `3E`), `page` (default 1), and `limit` (default 20, maximum 50). The pagination window is capped at 10,000 matching schedules. Journey options within each schedule have separate `journeyPage` (default 1) and `journeyLimit` (default/maximum 20), with `journeyPagination.total` in the response. This keeps large city combinations within the gateway response limit; request later journey pages to retrieve the remaining options. Unknown query fields and invalid dates are rejected. Results sort by train number and schedule ID; journey options within a result sort by departure time, boarding sequence, and destination sequence.

Use station codes or city `value` tokens returned by `/locations` in `from` and `to`, and a date when the train actually operates. Station→station, city→station, station→city, and city→city are supported. `date` is the local **boarding-station date**, not necessarily the origin date. The response groups journey options by matching schedule; `pagination.total` counts schedules. Each journey identifies its origin departure date and the exact boarding/destination stop occurrences, with zoned ISO timestamps, duration, and distance. Repeated stations and overnight/multi-day travel are supported. Timezone calculations use IANA zones and elapsed travel minutes, including daylight-saving boundaries.

### Autocomplete and city selections

The website can call `/api/v1/search/locations?q=...` as someone types (a frontend is not built yet). Results contain `type: "STATION"` with `value: "HYB"`, or `type: "CITY"` with an opaque `value`, `city`, `state`, `label: "Hyderabad — All stations"`, and `stationCount`. Keep the selected `value`; do not send the label or misspelled input as a train-search location. `/stations` retains its previous station-only response shape.

For example, fetch `/locations?q=Hydrabad`, copy the Hyderabad CITY result's `value`, then send it in a URL-encoded `from` query parameter with `to=NDLS&date=2030-01-07`. The Postman location request saves its first city selection to `fromCity` for the city-search request. Suggestions only exist for active stations already entered in the catalogue.

Exact station codes rank first, followed by prefix matches, then fuzzy matches. Names/cities tolerate small substitutions, insertions, deletions, and transpositions. Fuzzy matching uses bounded expansions and `AUTO:4,7` (no edits for 1–3 character terms, one for 4–6, up to two for longer terms). It is a suggestion mechanism, not a guarantee for arbitrary spelling errors or aliases. A separate fuzzy clause is necessary because [Elastic's boolean-prefix query does not fuzz the final prefix token](https://www.elastic.co/docs/reference/query-languages/query-dsl/query-dsl-match-bool-prefix-query).

City membership uses normalized **city + state** metadata from admin stations; case and repeated whitespace are ignored. Same-named cities in different states stay separate. Suggestions group across the full active station index, not only the displayed station suggestions. Train search matches city fields directly in ordered schedule stops, so it does not truncate membership to the autocomplete limit. Inactive stations are excluded. City names and station membership refresh through the existing catalogue events and schedule dependency rebuilds. Different catalogue city names (such as a neighbouring municipality) are not automatically combined into a metropolitan area; maintain consistent admin metadata for that grouping.

Existing indices receive additive mappings and a durable queued rebuild on service restart; source data, Kafka offsets, and processed-event history are preserved.

Only published schedules are searchable. An inactive train or any inactive station used by a schedule hides that schedule until corrected/reactivated. Archived route/layout/composition definitions remain valid historical references for already-published schedules; archiving the schedule itself removes it from search. Drafts are stored in the projection but not returned as operating trains.

Results list configured travel classes and include a cached `availability` object on each journey. Live train position remains separate. Index changes become visible asynchronously, usually within a few seconds after the Kafka event is consumed. `/ready` and public queries return 503 while the initial catalogue/index warm-up is incomplete or dependencies are unavailable.

Import [the Postman collection](postman/IRCTC-Search.postman_collection.json). Set its `from`, `to`, `journeyDate`, and `trainNumber` variables to actual catalogue data. The admin collection can create and publish a demo schedule first; it intentionally creates data only when you run it. Login with an admin cookie only when using the rebuild request.

## Data flow and ownership

```text
Admin PostgreSQL + outbox
            |
       irctc.catalog.v1
            |
    Search consumer group
            |
 Search PostgreSQL transaction
   processed_events + catalogue projection + durable index_jobs
            |
     Background indexer
            |
       Elasticsearch
            |
  Search API through gateway
```

Search owns these PostgreSQL tables:

- `processed_events`: durable event-ID deduplication. `accepted` means projection/jobs committed; `stale` means the entity revision was already applied or superseded. It does not mean Elasticsearch has finished indexing.
- `catalog_entities`: latest source revision and snapshot per entity; retained deletion tombstones prevent older events resurrecting data.
- `schedule_dependencies`: station/train references used to refresh affected schedules when their current metadata or active status changes.
- `index_jobs`: durable indexing work, retry attempts, and next retry time.
- `search_metadata`: initial-sync completion checkpoint.
- `search_migrations`: SQL migration history.

PostgreSQL is durable projection/job state; Elasticsearch is the query index. This service never reads admin's database directly. A short transaction-level advisory lock serializes catalogue projection writes across replicas so snapshot seeding and dependency fan-out cannot deadlock. Index workers use row locks and `SKIP LOCKED` to share jobs.

The consumer validates version-1 event envelopes and timetable snapshots. It checks event IDs/entity revisions and commits a Kafka offset only after PostgreSQL projection/job work commits. Duplicate event IDs are skipped; older entity revisions are recorded as stale. Complete schedule snapshots can seed station/train records when their separate events have not arrived. Embedded older revisions never overwrite newer station/train data.

If Elasticsearch is down, valid Kafka events can still be durably accepted into PostgreSQL jobs. Kafka lag may be zero while indexing jobs remain pending. Indexing retries with backoff up to 60 seconds. Each document has a deterministic entity ID and a monotonic **index revision**, separate from its source revision. Elasticsearch external versioning rejects stale writes and permits safe retries after an acknowledgement is lost. Deletions use inactive tombstone documents, preserving their version history. Consumers must not share this service's group with inventory; each service needs its own copy of the catalogue stream.

Invalid Kafka payloads go to **`irctc.search.dlq.v1`**, containing only event ID, reason, original topic/partition/offset, and failure time. Source payloads and credentials are not copied to the DLQ. The source offset advances only after DLQ acknowledgement. Database/infrastructure failures remain retriable and uncommitted. There is no automatic DLQ replay endpoint.

Elasticsearch has three explicit-mapping indices: `irctc-search-v1-stations`, `irctc-search-v1-trains`, and `irctc-search-v1-schedules`. Schedule documents have nested boarding-stop entries with downstream station codes; one nested match enforces the correct station order and calendar. This avoids materializing a separate document for every possible station pair.

## Initial sync and rebuild

Kafka retention is finite. On startup, and periodically every five minutes, searchservice reads current stations/trains/schedules through adminservice's private `/internal/catalog/snapshot` endpoint. Requests use the separate `CATALOG_SYNC_SECRET`, bounded pages, and stable snapshot IDs. That endpoint is not routed publicly. Entity revision checks make snapshot/Kafka overlap safe.

The initial service readiness waits for a successful catalogue sync and index warm-up. A previously initialized projection can continue serving while a later sync retries an unavailable adminservice. Kafka continues applying newer changes independently. New or lost Elasticsearch indices queue a rebuild from retained search PostgreSQL state; there is no need to reset Kafka offsets or lose duplicate history.

An administrator can explicitly queue a rebuild:

```http
POST http://localhost:3000/api/v1/search/reindex
Content-Type: application/json

{}
```

This requires the normal admin login cookie. The endpoint returns 202 with `queuedJobs`; the background worker processes them. It briefly marks search as initializing while the requested rebuild drains. The gateway checks the current database role through userservice and has an independent circuit breaker for searchservice. JWT verification stays in the gateway.

Operational CLI equivalent:

```powershell
docker compose exec searchservice npm run search:rebuild
```

The CLI rebuilds from local projection state, with no index deletion. It queues work for the running indexer and does not force the runtime's in-memory readiness flag. Both paths preserve source databases and data volumes.

## Inspect

Kibana → Dev Tools:

```http
GET irctc-search-v1-stations/_search
GET irctc-search-v1-trains/_search
GET irctc-search-v1-schedules/_search
```

Default Elasticsearch security is disabled only for this local development stack; keep its private ports and loopback GUI binding. Configure TLS/authentication and appropriate access controls for deployment. Do not manually edit the generated indices; update admin data or queue a rebuild.

In pgAdmin select `irctc_search`:

```sql
SELECT event_id, entity_type, entity_revision, status, processed_at
FROM processed_events ORDER BY processed_at DESC;

SELECT entity_type, entity_id, attempts, next_attempt_at
FROM index_jobs ORDER BY created_at;
```

Kafka UI at http://localhost:8082 shows consumer group `irctc-search-catalog-v1` and the search DLQ. `/health` is liveness; `/ready` checks PostgreSQL, Elasticsearch, consumer group membership, and initial warm-up. Test topics/groups/indices use unique names and are removed after verification.

## Tests

`test/calendar.test.js` is a pure unit suite. Integration tests require real PostgreSQL/Kafka/Elasticsearch, a migrated `irctc_search_test_<hex>` database, a separate migrated admin/user source database, and `ELASTICSEARCH_INDEX_PREFIX=irctc-search-test-<unique>`. Supply the source database through `DATABASE_URL` and search database through `SEARCH_DATABASE_URL` when importing both services into one test process. Normal runtime uses only its own `DATABASE_URL`.

The integration suite covers typo/prefix suggestions, exact-code ranking, city/state grouping, city membership beyond autocomplete limits, all city/station search combinations, journey pagination, city metadata updates, additive mapping upgrades, overnight boarding dates, repeated station occurrences, timezone/DST changes, stale/duplicate events, station/train fan-out, ES outage recovery, Kafka offset behavior, safe DLQ handling, database recovery, private snapshot bootstrap, public gateway searches, authorized rebuilds, and rebuilding lost indices. All fixtures remain in disposable databases/indices/topics; no test sends email or changes development roles.

Official references: [Elastic Docker setup](https://www.elastic.co/docs/deploy-manage/deploy/self-managed/install-elasticsearch-docker-basic), [Kibana Docker setup](https://www.elastic.co/docs/deploy-manage/deploy/self-managed/install-kibana-with-docker), and [JavaScript client compatibility](https://www.elastic.co/docs/reference/elasticsearch/clients/javascript/installation).

## Inventory availability in train search

Each `journeys[]` entry now includes `availability`: its status, source `SEARCH_CACHE`, run ID/revision, observation time, and `classes[]` with `classCode`, status, total, locked, booked, occupied and available counts. A `classCode` query limits these counts to that class. Date, exact boarding/destination stop occurrences, overnight origin dates, and city search options all retain their existing timetable semantics. There is no extra frontend request required to display these counts in the train list.

Example for a train with bookings on different route segments:

```json
{
  "status": "CACHED",
  "source": "SEARCH_CACHE",
  "runId": "<dated-run-id>",
  "revision": 3,
  "asOf": "2026-12-16T10:00:00.000Z",
  "classes": [
    {"classCode":"SL","status":"CACHED","total":100,"locked":5,"booked":20,"occupied":25,"available":75}
  ]
}
```

Counts represent seats free across the entire selected segment, not the minimum of independent segment counts. A seat may appear in locked and booked categories for different portions of the same requested journey, so occupied is their distinct union. One compact, compressed count matrix per class/run supports all stop pairs; Elasticsearch stores no physical-seat identifiers or passenger/booking details. The count matrix is read server-side; the response contains only counts for the selected journey.

Statuses:

- `CACHED`: a usable snapshot for that date and exact stop timings.
- `PENDING`: inventory has not arrived (including dates outside Inventory's current window); numeric counts are null, never fabricated zero.
- `STALE`: too old, a hold deadline passed, an older class revision is still catching up, or timetable times disagree; counts are null.
- `UNAVAILABLE`: the inventory consumer/lookup is unavailable; counts are null while timetable search can continue.
- `CANCELLED`, `SUSPENDED`, `DEPARTED`: sellable availability is zero for that run/journey.
- `PARTIAL`: classes currently have different statuses; inspect each class.

`INVENTORY_CACHE_MAX_AGE_SECONDS` defaults to 900. Snapshots refresh every five minutes, and a class snapshot also expires at its earliest active hold deadline. Search remains eventually consistent; the frontend must use Inventory for a fresh selected-journey check, and future hold/booking operations must atomically verify availability there. Counts can change between displaying results and booking.

The new consumer reads `irctc.inventory.v1` under independent group `irctc-search-inventory-v1`, acknowledging only after the PostgreSQL projection/job transaction commits. Search adds three tables: `inventory_snapshots`, `processed_inventory_events`, and `inventory_index_jobs`. Stale revisions are ignored; same-revision observations update only when their `asOf` is newer. Snapshot synchronization uses the same comparison without filling the processed-event table with periodic observations. Legacy version-1 full-route events are recorded as legacy and replaced through snapshot sync.

Inventory index: `irctc-search-v1-availability`, with one document per run/class. Elasticsearch external versioning uses the durable local index revision, supporting retries and rebuilds without old writes winning. The compressed matrix uses Elasticsearch's [binary field](https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/binary) and remains in stored source. Catalogue and inventory indexing jobs retry independently with capped backoff. Kafka lag can be zero while either job queue still has work.

Invalid inventory messages go to `irctc.search.inventory.dlq.v1` (three partitions, seven days), with diagnostic metadata only; database failures remain retriable/uncommitted. This is separate from the existing catalogue DLQ. There is no automatic DLQ replay.

New config: `INVENTORY_SERVICE_URL` (Docker http://inventoryservice:3005), matching `INVENTORY_SYNC_SECRET` in both services, `KAFKA_INVENTORY_TOPIC`, `KAFKA_INVENTORY_GROUP_ID`, and `KAFKA_INVENTORY_DLQ_TOPIC`. Compose creates the topic and applies both services' additive migrations. Existing source data and Kafka offsets are preserved. Search reads inventory only via Kafka and the authenticated private snapshot API, never its database.

Admin `POST /api/v1/search/reindex` and `npm run search:rebuild` queue both catalogue and inventory projections. Lost inventory indices rebuild from Search's durable projection; expired Kafka history recovers via Inventory's snapshot API. The snapshot route is not exposed by the gateway.

To test in Postman, use the existing train-search request for a published schedule within Inventory's rolling window (default 30 origin dates). Inspect `data[].journeys[].availability.classes[]`, and compare a particular journey with the Inventory API using its run ID and from/to stop sequences. Generated demo dates in 2030 will show PENDING until their inventory window is configured/created; choose a real upcoming operating date instead. Tests use disposable databases/topics/indices and cover exact partial counts, legacy/invalid events, duplicates/stale revisions, hold deadlines, cancellations, Kafka/database/ES outages, recovery snapshots and index rebuilding.
