const { z } = require('zod');
const { date } = require('./catalogValidation');
const { departuresOnDate } = require('./calendar');
const { BOARDING_DATE_SCRIPT } = require('./indexStore');
const { locationValue, selector, matches } = require('./locations');

const trainQuery = z
  .object({
    from: locationValue,
    to: locationValue,
    date,
    classCode: z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    journeyPage: z.coerce.number().int().min(1).max(10000).default(1),
    journeyLimit: z.coerce.number().int().min(1).max(20).default(20),
  })
  .strict()
  .refine(
    (value) => value.page * value.limit <= 10000,
    'Pagination exceeds the search result window',
  );
const stationQuery = z
  .object({
    q: z.string().trim().max(100).default(''),
    limit: z.coerce.number().int().min(1).max(20).default(10),
  })
  .strict();

// Rejects partial results. Showing half the trains would be worse than an error.
function requireComplete(result) {
  if (result.timed_out || result._shards?.failed) throw new Error('Search did not complete');
  return result;
}

// The public fields of a station.
function stationData(row) {
  return {
    id: row.entityId,
    code: row.code,
    name: row.name,
    city: row.city,
    state: row.state,
    timezone: row.timezone,
  };
}

// Matches what the user is typing, including small spelling mistakes.
function suggestionQuery(q, cityOnly = false) {
  const filter = [{ term: { active: true } }, { term: { deleted: false } }];
  if (!q) return { bool: { filter } };

  // A bool_prefix query cannot fuzz its final token, so add a separate, bounded
  // fuzzy clause. Constant scores keep exact/prefix matches above typo matches.
  const prefix = {
    multi_match: {
      query: q,
      type: 'bool_prefix',
      operator: 'and',
      fields: cityOnly ? ['city'] : ['name', 'name._2gram', 'name._3gram', 'city'],
    },
  };
  const fuzzy = {
    multi_match: {
      query: q,
      fields: cityOnly ? ['city'] : ['name', 'city'],
      operator: 'and',
      fuzziness: 'AUTO:4,7',
      prefix_length: 0,
      max_expansions: 25,
      fuzzy_transpositions: true,
    },
  };
  const fuzzyPrefix = {
    multi_match: {
      ...prefix.multi_match,
      fuzziness: 'AUTO:4,7',
      prefix_length: 0,
      max_expansions: 25,
      fuzzy_transpositions: true,
    },
  };
  const should = [
    { constant_score: { filter: prefix, boost: 10 } },
    { constant_score: { filter: fuzzy, boost: 1 } },
    { constant_score: { filter: fuzzyPrefix, boost: 1 } },
  ];

  if (!cityOnly) {
    should.push(
      { constant_score: { filter: { prefix: { code: q.toUpperCase() } }, boost: 20 } },
      { constant_score: { filter: { term: { code: q.toUpperCase() } }, boost: 100 } },
    );
  }

  return { bool: { filter, should, minimum_should_match: 1 } };
}

// Wraps a station match as an autocomplete suggestion.
function stationSuggestion(hit) {
  const station = stationData(hit._source);
  return {
    score: hit._score || 0,
    item: {
      type: 'STATION',
      value: station.code,
      ...station,
      label: station.name + ' (' + station.code + ')',
    },
  };
}

// Wraps a group of stations as a "City - All stations" suggestion.
function citySuggestion(bucket) {
  const { city, state } = bucket.sample.hits.hits[0]._source;
  return {
    score: bucket.score.value || 0,
    item: {
      type: 'CITY',
      id: bucket.key,
      value: bucket.key,
      city,
      state,
      label: city + ' — All stations',
      stationCount: bucket.doc_count,
    },
  };
}

// Orders suggestions: best score first, then cities before stations, then by value so that
// equal results always appear in the same order.
function bySuggestionRank(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  if (a.item.type !== b.item.type) return a.item.type === 'CITY' ? -1 : 1;
  return a.item.value.localeCompare(b.item.value);
}

// Matches schedules that leave the origin on the requested date and reach the destination
// later. Each stop is a nested document that lists the places after it, so one stop must
// satisfy all three conditions together.
function boardingFilter(from, to, date) {
  const fromField = from.kind === 'city' ? 'departures.cityKey' : 'departures.stationCode';

  const toField =
    to.kind === 'city' ? 'departures.downstreamCityKeys' : 'departures.downstreamCodes';

  return {
    nested: {
      path: 'departures',
      query: {
        bool: {
          filter: [
            { term: { [fromField]: from.value } },
            { term: { [toField]: to.value } },
            {
              script: {
                script: { lang: 'painless', source: BOARDING_DATE_SCRIPT, params: { date } },
              },
            },
          ],
        },
      },
      inner_hits: { name: 'boardings', size: 200 },
    },
  };
}

// Lists every way to board this train: the stop, the dated run and the possible
// destinations, earliest boarding first.
function boardingOptions(row, boardingSequences, to, date) {
  const options = [];
  for (const stop of row.stops.filter((value) => boardingSequences.includes(value.sequence))) {
    const targets = row.stops
      .filter(
        (value) =>
          value.sequence > stop.sequence &&
          matches(value, to) &&
          value.arrivalOffsetMinutes !== null,
      )
      .sort((a, b) => a.sequence - b.sequence);

    for (const run of departuresOnDate(row, stop, date)) options.push({ stop, run, targets });
  }

  return options.sort(
    (a, b) =>
      a.run.boarding.toMillis() - b.run.boarding.toMillis() || a.stop.sequence - b.stop.sequence,
  );
}

// Describes one journey: where and when it starts and ends, how long and how far.
function buildJourney(row, { stop, run }, target) {
  const arrival = run.originDeparture
    .plus({ minutes: target.arrivalOffsetMinutes })
    .setZone(target.timezone);

  return {
    id: [row.entityId, run.originDate, stop.sequence, target.sequence].join(':'),
    originDate: run.originDate,
    from: {
      code: stop.code,
      name: stop.name,
      stopSequence: stop.sequence,
      departure: run.boarding.toISO(),
    },
    to: {
      code: target.code,
      name: target.name,
      stopSequence: target.sequence,
      arrival: arrival.toISO(),
    },
    durationMinutes: target.arrivalOffsetMinutes - stop.departureOffsetMinutes,
    distanceKm: (target.distanceMeters - stop.distanceMeters) / 1000,
  };
}

// Builds one search result: the train and one page of its journeys. City searches can match
// many boarding and destination pairs, so journeys have their own pagination.
function trainResult(hit, to, query) {
  const row = hit._source;
  const sequences = hit.inner_hits.boardings.hits.hits.map((value) => value._source.sequence);

  const pairs = boardingOptions(row, sequences, to, query.date).flatMap((option) =>
    option.targets.map((target) => ({ option, target })),
  );

  // Elasticsearch said this train matches, so finding no journey means the data disagrees.
  if (!pairs.length) throw new Error('Search calendar projection is inconsistent');
  const start = (query.journeyPage - 1) * query.journeyLimit;

  return {
    scheduleId: row.entityId,
    scheduleVersion: row.scheduleVersion,
    train: {
      id: row.trainId,
      trainNumber: row.trainNumber,
      name: row.trainName,
      trainType: row.trainType,
    },
    classes: row.classCodes,
    journeys: pairs
      .slice(start, start + query.journeyLimit)
      .map(({ option, target }) => buildJourney(row, option, target)),
    journeyPagination: { page: query.journeyPage, limit: query.journeyLimit, total: pairs.length },
  };
}

// The read side of search: every query the public search API can run.
function createSearchQueries(indexStore, inventoryOptions = {}) {
  const elastic = indexStore.elastic;

  const inventory = require('./inventoryReader').createInventoryReader({
    elastic,
    index: indexStore.names.STATION.replace(/-stations$/, '-availability'),
    ...inventoryOptions,
  });

  // Finds matching stations, best match first.
  async function stationHits(query) {
    return requireComplete(
      await elastic.search({
        index: indexStore.names.STATION,
        size: query.limit,
        allow_partial_search_results: false,
        timeout: '3s',
        query: suggestionQuery(query.q),
        sort: [{ _score: 'desc' }, { code: 'asc' }],
      }),
    );
  }

  // Lists matching stations without cities.
  async function stations(input) {
    return {
      data: (await stationHits(stationQuery.parse(input))).hits.hits.map(({ _source }) =>
        stationData(_source),
      ),
    };
  }

  // Finds matching cities by grouping their stations. The score is the best station score.
  async function cityHits(query) {
    return requireComplete(
      await elastic.search({
        index: indexStore.names.STATION,
        size: 0,
        allow_partial_search_results: false,
        timeout: '3s',
        query: suggestionQuery(query.q, true),
        aggs: {
          cities: {
            terms: {
              field: 'cityKey',
              size: query.limit,
              order: [{ score: 'desc' }, { _key: 'asc' }],
            },
            aggs: {
              score: { max: { script: { source: '_score' } } },
              sample: {
                top_hits: { size: 1, sort: [{ code: 'asc' }], _source: ['city', 'state'] },
              },
            },
          },
        },
      }),
    );
  }

  // Autocomplete for the search form: single stations and "all stations" of a city, mixed.
  async function locations(input) {
    const query = stationQuery.parse(input);
    const [stationResult, cityResult] = await Promise.all([stationHits(query), cityHits(query)]);

    const suggestions = [
      ...stationResult.hits.hits.map(stationSuggestion),
      ...cityResult.aggregations.cities.buckets.map(citySuggestion),
    ];

    suggestions.sort(bySuggestionRank);
    return { data: suggestions.slice(0, query.limit).map((suggestion) => suggestion.item) };
  }

  // Looks up one active train by its number.
  async function trainDetails(value) {
    const number = z
      .string()
      .regex(/^\d{1,10}$/)
      .parse(value);
    const result = requireComplete(
      await elastic.search({
        index: indexStore.names.TRAIN,
        size: 1,
        allow_partial_search_results: false,
        query: {
          bool: {
            filter: [
              { term: { trainNumber: number } },
              { term: { active: true } },
              { term: { deleted: false } },
            ],
          },
        },
      }),
    );

    const row = result.hits.hits[0]?._source;
    if (!row) throw Object.assign(new Error('Train not found'), { statusCode: 404 });
    return {
      data: {
        id: row.entityId,
        trainNumber: row.trainNumber,
        name: row.name,
        trainType: row.trainType,
      },
    };
  }

  // Finds direct trains between two places on a date, with cached seat counts.
  async function trains(input) {
    const query = trainQuery.parse(input);
    const from = selector(query.from);
    const to = selector(query.to);
    const filter = [{ term: { active: true } }, { term: { deleted: false } }];
    if (query.classCode) filter.push({ term: { classCodes: query.classCode } });
    filter.push(boardingFilter(from, to, query.date));

    const result = requireComplete(
      await elastic.search({
        index: indexStore.names.SCHEDULE,
        allow_partial_search_results: false,
        track_total_hits: true,
        timeout: '5s',
        from: (query.page - 1) * query.limit,
        size: query.limit,
        _source: { excludes: ['departures'] },
        query: { bool: { filter } },
        sort: [{ trainNumber: 'asc' }, { entityId: 'asc' }],
      }),
    );

    const data = result.hits.hits.map((hit) => trainResult(hit, to, query));
    await inventory.attach(data, query.classCode);

    const { total } = result.hits;
    return {
      data,
      pagination: {
        page: query.page,
        limit: query.limit,
        total: typeof total === 'number' ? total : total.value,
      },
    };
  }

  return { stations, locations, trains, trainDetails };
}

module.exports = { createSearchQueries, trainQuery, stationQuery };
