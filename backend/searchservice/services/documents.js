const { weekdayNumbers } = require('./calendar');
const { cityKey } = require('./locations');

// Converts database rows into the documents stored in Elasticsearch.

// Fields every document has. `active` starts as false, so an unfinished or deleted item can
// never appear in search results.
function base(row) {
  return {
    entityId: row.entity_id,
    sourceRevision: row.source_revision,
    indexRevision: Number(row.index_revision),
    active: false,
    deleted: Boolean(row.payload.deleted),
  };
}

// Builds a station document.
function stationFields(data) {
  return {
    active: data.isActive,
    code: data.code,
    name: data.name,
    city: data.city,
    state: data.state,
    cityKey: cityKey(data.city, data.state),
    timezone: data.timezone,
  };
}

// Builds a train document.
function trainFields(data) {
  return {
    active: data.status === 'ACTIVE',
    trainNumber: data.trainNumber,
    name: data.name,
    trainType: data.trainType,
  };
}

// Loads the newest copy of the train and stations a schedule uses.
async function loadLatestDependencies(client, scheduleId) {
  const { rows } = await client.query(
    `SELECT e.entity_type, e.entity_id, e.payload FROM schedule_dependencies d
     JOIN catalog_entities e ON e.entity_type=d.dependency_type AND e.entity_id=d.dependency_id
     WHERE d.schedule_id=$1`,
    [scheduleId],
  );

  return new Map(rows.map((row) => [row.entity_type + ':' + row.entity_id, row.payload]));
}

// Joins each route stop with its station and timing, in travel order.
function scheduleStops(data, latest) {
  const timings = new Map(data.timings.map((value) => [value.routeStopId, value]));
  return [...data.route.stops]
    .sort((a, b) => a.stopSequence - b.stopSequence)
    .map((value) => {
      const station = latest.get('STATION:' + value.stationId) || value.station;
      const timing = timings.get(value.id);
      return {
        id: value.id,
        stationId: value.stationId,
        code: station.code,
        name: station.name,
        cityKey: cityKey(station.city, station.state),
        timezone: station.timezone,
        active: station.isActive && !station.deleted,
        sequence: value.stopSequence,
        distanceMeters: value.distanceFromOriginMeters,
        arrivalOffsetMinutes: timing.arrivalOffsetMinutes,
        departureOffsetMinutes: timing.departureOffsetMinutes,
      };
    });
}

// Lists the travel classes that have at least one seat for sale.
function bookableClasses({ coaches, coachTypes }) {
  const codes = coaches
    .map((coach) => coachTypes.find((layout) => layout.id === coach.coachTypeId))
    .filter((layout) => layout.seats.some((seat) => seat.isBookable))
    .map((layout) => layout.classCode);

  return [...new Set(codes)].sort();
}

// Lists each boarding stop together with every place that can be reached from it. Working
// this out while indexing turns "A to B" searches into a simple lookup.
function scheduleDepartures(stops, calendar) {
  return stops
    .filter((stop) => stop.departureOffsetMinutes !== null)
    .map((stop) => {
      const reachable = stops.filter(
        (next) =>
          next.sequence > stop.sequence && next.arrivalOffsetMinutes !== null && next.active,
      );

      return {
        stationCode: stop.code,
        cityKey: stop.cityKey,
        sequence: stop.sequence,
        stationTimezone: stop.timezone,
        ...calendar,
        departureOffsetMinutes: stop.departureOffsetMinutes,
        downstreamCodes: [...new Set(reachable.map((next) => next.code))],
        downstreamCityKeys: [...new Set(reachable.map((next) => next.cityKey))],
      };
    });
}

// Builds a schedule document, using the newest train and station details.
async function scheduleFields(client, data) {
  const latest = await loadLatestDependencies(client, data.id);
  const train = latest.get('TRAIN:' + data.trainId) || data.train;
  const stops = scheduleStops(data, latest);

  // The dates on which the train starts its journey.
  const calendar = {
    originTimezone: stops[0].timezone,
    originClock: data.originDepartureTime,
    runningDays: weekdayNumbers(data.runningDays),
    validFrom: data.validFrom,
    validUntil: data.validUntil,
  };

  return {
    active: train.status === 'ACTIVE' && !train.deleted && stops.every((stop) => stop.active),
    trainId: data.trainId,
    trainNumber: train.trainNumber,
    trainName: train.name,
    trainType: train.trainType,
    scheduleVersion: data.version,
    classCodes: bookableClasses(data.composition),
    ...calendar,
    stops,
    departures: scheduleDepartures(stops, calendar),
  };
}

// Chooses the right builder for a row. Deleted items and unpublished schedules keep only the
// basic fields, which hides them from search.
async function documentFor(client, row) {
  const data = row.payload;
  const common = base(row);
  if (data.deleted) return common;
  if (row.entity_type === 'STATION') return { ...common, ...stationFields(data) };
  if (row.entity_type === 'TRAIN') return { ...common, ...trainFields(data) };
  if (row.entity_type !== 'SCHEDULE') throw new Error('Unsupported search document');
  if (data.status !== 'PUBLISHED') return common;
  return { ...common, ...(await scheduleFields(client, data)) };
}

module.exports = { documentFor };
