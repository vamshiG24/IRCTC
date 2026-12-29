const { decodeMatrix, readCounts } = require('../../shared/inventoryCounts');

// Adds cached seat counts to search results. The counts can be slightly old, so each one
// carries a status and the seat hold always checks the real inventory again.

const RUNS_PER_QUERY = 16;
const UNKNOWN_COUNTS = { total: null, locked: null, booked: null, occupied: null, available: null };

// Identifies one train on one date.
function runKey(scheduleId, originDate) {
  return scheduleId + ':' + originDate;
}

// Reads cached seat counts and decides whether they can still be trusted.
function createInventoryReader({
  elastic,
  index,
  maxAgeSeconds = 900,
  online = () => true,
  now = () => Date.now(),
}) {
  // Loads the count rows of one batch of runs.
  async function searchRows(runKeys, classCode) {
    const filter = [{ terms: { runKey: runKeys } }];
    if (classCode) filter.push({ term: { classCode } });

    const result = await elastic.search({
      index,
      size: 128,
      allow_partial_search_results: false,
      timeout: '3s',
      query: { bool: { filter } },
    });

    if (result.timed_out || result._shards?.failed) throw new Error('Inventory lookup incomplete');
    return result.hits.hits.map((hit) => hit._source);
  }

  // Loads the counts for every run in the results, grouped by run. A failure does not break
  // the search; it only marks seat counts as unavailable. A 404 means the index is still new.
  async function loadRows(data, classCode) {
    const keys = [
      ...new Set(
        data.flatMap((train) =>
          train.journeys.map((journey) => runKey(train.scheduleId, journey.originDate)),
        ),
      ),
    ];

    const rowsByRun = new Map();
    let unavailable = false;
    for (let offset = 0; offset < keys.length; offset += RUNS_PER_QUERY) {
      try {
        for (const row of await searchRows(
          keys.slice(offset, offset + RUNS_PER_QUERY),
          classCode,
        )) {
          const key = runKey(row.scheduleId, row.originDate);
          if (!rowsByRun.has(key)) rowsByRun.set(key, []);
          rowsByRun.get(key).push(row);
        }
      } catch (error) {
        if (error.meta?.statusCode !== 404) unavailable = true;
      }
    }

    return { rowsByRun, unavailable };
  }

  // Counts are out of date when a newer revision exists, they are too old, a seat hold inside
  // them has expired, or the timetable has changed since they were calculated.
  function isStale(row, journey, newestRevision) {
    const boarding = row.stops[journey.from.stopSequence - 1];
    const destination = row.stops[journey.to.stopSequence - 1];
    return (
      row.revision < newestRevision ||
      now() - Date.parse(row.asOf) > maxAgeSeconds * 1000 ||
      (row.validUntil && Date.parse(row.validUntil) <= now()) ||
      Date.parse(boarding?.departureAt) !== Date.parse(journey.from.departure) ||
      Date.parse(destination?.arrivalAt) !== Date.parse(journey.to.arrival)
    );
  }

  // Reads the counts for one journey and class. The decoded matrix is kept on the row, because
  // several journeys on the page can use the same run.
  function readClass(row, journey, newestRevision) {
    if (isStale(row, journey, newestRevision)) return { status: 'STALE' };
    try {
      row.decoded ??= decodeMatrix(row.counts, row.stopCount);

      const counts = readCounts(
        row.decoded,
        row.stopCount,
        journey.from.stopSequence,
        journey.to.stopSequence,
        row.total,
      );

      if (row.status !== 'OPEN') return { status: row.status, counts: { ...counts, available: 0 } };
      if (Date.parse(journey.from.departure) <= now()) {
        return { status: 'DEPARTED', counts: { ...counts, available: 0 } };
      }

      return { status: 'CACHED', counts };
    } catch {
      return { status: 'UNAVAILABLE' };
    }
  }

  // Builds the availability block of one journey, with one entry per travel class.
  function journeyAvailability(rows, journey, classCodes, unavailable) {
    const newestRevision = Math.max(0, ...rows.map((row) => row.revision));
    const classes = [];
    let asOf = null;
    let runId = null;
    for (const classCode of classCodes) {
      const row = rows.find((value) => value.classCode === classCode);
      let result = { status: 'PENDING' };
      if (unavailable || !online()) {
        result = { status: 'UNAVAILABLE' };
      } else if (row) {
        runId = row.runId;
        if (!asOf || row.asOf > asOf) asOf = row.asOf;
        result = readClass(row, journey, newestRevision);
      }

      classes.push({ classCode, status: result.status, ...(result.counts || UNKNOWN_COUNTS) });
    }

    // One status for the journey when all classes agree, otherwise PARTIAL.
    const statuses = new Set(classes.map((row) => row.status));
    return {
      status: statuses.size === 1 ? classes[0].status : 'PARTIAL',
      source: 'SEARCH_CACHE',
      runId,
      revision: newestRevision || null,
      asOf,
      classes,
    };
  }

  // Adds an `availability` block to every journey in the search results.
  async function attach(data, classCode) {
    const { rowsByRun, unavailable } = await loadRows(data, classCode);
    for (const train of data) {
      const classCodes = classCode ? [classCode] : train.classes;
      for (const journey of train.journeys) {
        const rows = rowsByRun.get(runKey(train.scheduleId, journey.originDate)) || [];
        journey.availability = journeyAvailability(rows, journey, classCodes, unavailable);
      }
    }

    return data;
  }

  return { attach };
}

module.exports = { createInventoryReader };
