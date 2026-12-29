const { randomUUID, randomInt } = require('node:crypto');

function fixture(options = {}) {
  const station = (code, name) => ({
    id: randomUUID(),
    revision: 1,
    code: (code + (options.suffix || '')).slice(0, 10),
    name,
    city: 'Test City',
    state: 'Test State',
    timezone: options.timezone || 'Asia/Kolkata',
    isActive: true,
  });

  const a = station('ORIG', 'Origin Station');
  const b = station('MID', 'Middle Station');
  const c = station('DEST', 'Destination Station');

  const train = {
    id: randomUUID(),
    revision: 1,
    trainNumber: String(randomInt(10000, 99999)),
    name: 'Search Test Express',
    trainType: 'EXPRESS',
    status: 'ACTIVE',
  };
  const route = {
    id: randomUUID(),
    routeCode: 'TEST',
    version: 1,
    status: 'PUBLISHED',
    stops: [a, b, c].map((value, index) => ({
      id: randomUUID(),
      stationId: value.id,
      station: value,
      stopSequence: index + 1,
      distanceFromOriginMeters: index * 100000,
    })),
  };
  const layout = {
    id: randomUUID(),
    code: 'TEST-SL',
    name: 'Sleeper',
    classCode: 'SL',
    layoutVersion: 1,
    status: 'PUBLISHED',
    seats: [{ id: randomUUID(), seatNumber: '1', seatType: 'LOWER', isBookable: true }],
  };
  const composition = {
    id: randomUUID(),
    trainId: train.id,
    version: 1,
    status: 'PUBLISHED',
    coaches: [{ id: randomUUID(), coachTypeId: layout.id, coachCode: 'S1', position: 1 }],
    coachTypes: [layout],
  };
  const schedule = {
    id: randomUUID(),
    revision: 2,
    version: 1,
    trainId: train.id,
    routeId: route.id,
    compositionId: composition.id,
    status: 'PUBLISHED',
    runningDays: ['MONDAY'],
    originDepartureTime: '23:30:00',
    validFrom: '2030-01-01',
    validUntil: '2030-12-31',
    train,
    route,
    composition,
    timings: route.stops.map((stop, index) => ({
      id: randomUUID(),
      routeStopId: stop.id,
      arrivalOffsetMinutes: [null, 90, 240][index],
      departureOffsetMinutes: [0, 95, null][index],
    })),
  };

  return { a, b, c, train, route, layout, composition, schedule };
}

function event(type, data, verb) {
  const prefixes = {
    STATION: 'station',
    TRAIN: 'train',
    SCHEDULE: 'train.schedule',
    ROUTE: 'route',
  };

  return {
    id: randomUUID(),
    version: 1,
    type: prefixes[type] + '.' + (verb || 'updated'),
    occurredAt: new Date().toISOString(),
    aggregate: { type, id: data.id, version: data.revision },
    data,
  };
}

module.exports = { fixture, event };
