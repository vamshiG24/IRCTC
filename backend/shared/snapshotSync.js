const { retryDelayMs } = require('./polling');

// Kafka carries live changes. These helpers copy a full snapshot from another service
// over HTTP, which fills a new database and repairs anything that was missed.

const REFRESH_MS = 300000;

// Reads a JSON response in chunks and stops as soon as it is larger than allowed.
async function readLimitedJson(response, maxBytes, tooLargeMessage) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(tooLargeMessage);
    chunks.push(Buffer.from(chunk));
  }

  return JSON.parse(Buffer.concat(chunks).toString());
}

// Downloads every page of a snapshot and passes each event to `onEvent`.
// `label` names the snapshot in error messages, for example "Catalogue".
async function readSnapshot({
  fetcher,
  baseUrl,
  path,
  params,
  headers,
  label,
  timeoutMs,
  maxBytes,
  maxEvents,
  isStopped,
  onEvent,
}) {
  let cursor;
  do {
    if (isStopped()) throw new Error(`${label} sync stopped`);
    const url = new URL(path, baseUrl);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    if (cursor) url.searchParams.set('cursor', cursor);

    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${label} snapshot unavailable`);
    }

    const page = await readLimitedJson(response, maxBytes, `${label} page is too large`);
    const validCursor = page.nextCursor === null || typeof page.nextCursor === 'string';
    if (!Array.isArray(page.events) || page.events.length > maxEvents || !validCursor) {
      throw new Error(`Invalid ${label.toLowerCase()} page`);
    }

    for (const event of page.events) await onEvent(event);
    // A repeated cursor would loop forever.
    if (page.nextCursor === cursor) throw new Error(`${label} cursor did not advance`);
    cursor = page.nextCursor;
  } while (cursor);
}

// Repeats `sync` every five minutes, or sooner with growing waits after a failure.
// Returns a function that stops the loop and waits for the run in progress.
function startSyncLoop({ sync, onSuccess = async () => {}, onFailure, onStop }) {
  let attempts = 0;
  let stopped = false;
  let timer;
  let pending;

  // Runs one sync and schedules the next.
  function tick() {
    pending = sync()
      .then(async () => {
        attempts = 0;
        await onSuccess();
      })
      .catch(() => {
        attempts++;
        onFailure(attempts);
      })
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(tick, attempts ? retryDelayMs(attempts) : REFRESH_MS);
      });
  }

  tick();
  return async () => {
    stopped = true;
    onStop();
    clearTimeout(timer);
    await pending;
  };
}

// Copies stations, trains and schedules from the admin service. Used by both inventory
// and search; `markComplete` lets each one record the first successful copy.
function createCatalogSync({
  projection,
  validateEvent,
  markComplete,
  config,
  logger,
  fetcher = fetch,
}) {
  let running = false;
  let stopRequested = false;

  // Copies the whole catalogue once. Old or repeated revisions are ignored by `apply`.
  async function sync() {
    if (running) {
      throw Object.assign(new Error('A catalogue sync is already running'), { statusCode: 409 });
    }

    if (!config.catalogSyncSecret || config.catalogSyncSecret.length < 32) {
      throw new Error('Configure CATALOG_SYNC_SECRET');
    }

    running = true;
    try {
      for (const resource of ['stations', 'trains', 'schedules']) {
        await readSnapshot({
          fetcher,
          baseUrl: config.adminServiceUrl,
          path: '/internal/catalog/snapshot',
          params: { resource, limit: '10' },
          headers: { 'X-Catalog-Sync-Key': config.catalogSyncSecret },
          label: 'Catalogue',
          timeoutMs: 15000,
          maxBytes: 2000000,
          maxEvents: 10,
          // Lets a shutdown stop the copy between two pages.
          isStopped: () => stopRequested,
          // Each copied item goes through the same checks as a live Kafka event.
          onEvent: (event) => projection.apply(validateEvent(event)),
        });
      }

      await markComplete({ completedAt: new Date().toISOString() });
      logger.info('Catalogue synchronization complete');
    } finally {
      running = false;
    }
  }

  // Keeps the copy fresh in the background.
  function start(onSuccess) {
    return startSyncLoop({
      sync,
      onSuccess,
      // The loop retries by itself; this only logs the failure.
      onFailure: (attempts) =>
        logger.warn('Catalogue synchronization will be retried', { attempts }),
      // Tells a copy that is still running to stop at the next page.
      onStop: () => {
        stopRequested = true;
      },
    });
  }

  return {
    sync,
    start,
    // Tells callers whether a copy is in progress.
    get running() {
      return running;
    },
  };
}

module.exports = { createCatalogSync, readSnapshot, startSyncLoop };
