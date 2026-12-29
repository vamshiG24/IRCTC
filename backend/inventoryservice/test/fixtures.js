const { randomUUID, randomBytes } = require('node:crypto');

function fixture() {
  const suffix = randomBytes(3).toString('hex').toUpperCase();

  const stations = ['A', 'B', 'C'].map((prefix, index) => ({
    id: randomUUID(),
    revision: 1,
    code: prefix + suffix,
    name: 'Inventory station ' + index,
    city: 'Inventory City',
    state: 'State',
    timezone: 'Asia/Kolkata',
    isActive: true,
  }));
  const train = {
    id: randomUUID(),
    revision: 1,
    trainNumber: String(parseInt(suffix, 16)).slice(0, 8),
    name: 'Inventory Express',
    trainType: 'EXPRESS',
    status: 'ACTIVE',
  };
  const route = {
    id: randomUUID(),
    version: 1,
    stops: stations.map((station, index) => ({
      id: randomUUID(),
      stationId: station.id,
      station,
      stopSequence: index + 1,
      distanceFromOriginMeters: index * 100000,
    })),
  };
  const layouts = [
    {
      id: randomUUID(),
      classCode: 'SL',
      seats: [
        { id: randomUUID(), seatNumber: '1', seatType: 'LOWER', isBookable: true },
        { id: randomUUID(), seatNumber: '2', seatType: 'UPPER', isBookable: true },
        { id: randomUUID(), seatNumber: '3', seatType: 'UPPER', isBookable: false },
      ],
    },
    {
      id: randomUUID(),
      classCode: '3A',
      seats: [{ id: randomUUID(), seatNumber: '1', seatType: 'LOWER', isBookable: true }],
    },
  ];
  const composition = {
    id: randomUUID(),
    trainId: train.id,
    version: 1,
    coaches: layouts.map((layout, index) => ({
      id: randomUUID(),
      coachTypeId: layout.id,
      coachCode: index ? 'A1' : 'S1',
      position: index + 1,
    })),
    coachTypes: layouts,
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

  return { stations, train, route, composition, schedule };
}

function event(type, data, verb = 'updated') {
  const prefix = { STATION: 'station', TRAIN: 'train', SCHEDULE: 'train.schedule' };
  return {
    id: randomUUID(),
    version: 1,
    type: prefix[type] + '.' + verb,
    occurredAt: new Date().toISOString(),
    aggregate: { type, id: data.id, version: data.revision },
    data,
  };
}

module.exports = { fixture, event };
