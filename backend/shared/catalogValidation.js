// Checks that a published timetable has every stop once, in order, with times that only move
// forward. The first stop has no arrival and the last has no departure.
function checkTimetable(row, invalid) {
  const stops = [...row.route.stops].sort((a, b) => a.stopSequence - b.stopSequence);
  const times = new Map(row.timings.map((value) => [value.routeStopId, value]));
  if (
    stops.length < 2 ||
    times.size !== stops.length ||
    row.timings.length !== stops.length ||
    new Set(stops.map((value) => value.id)).size !== stops.length
  ) {
    invalid('Incomplete timetable');
  }

  let previous = 0;
  for (const [index, stop] of stops.entries()) {
    const time = times.get(stop.id);
    if (stop.stopSequence !== index + 1 || !time) {
      invalid('Invalid stop order');
      continue;
    }

    const { arrivalOffsetMinutes: arrival, departureOffsetMinutes: departure } = time;
    const isLast = index === stops.length - 1;
    if (index === 0) {
      if (arrival !== null || departure !== 0) invalid('Invalid origin timing');
    } else if (
      arrival === null ||
      arrival < previous ||
      (isLast ? departure !== null : departure === null) ||
      (departure !== null && departure < arrival)
    ) {
      invalid('Invalid stop chronology');
    }

    previous = departure ?? arrival;
  }
}

// Checks that coach codes are unique and that every coach has a known seat layout.
function checkCoaches({ coaches, coachTypes }, invalid) {
  const layoutIds = new Set(coachTypes.map((value) => value.id));
  if (
    !coaches.length ||
    new Set(coaches.map((value) => value.coachCode)).size !== coaches.length ||
    coaches.some((value) => !layoutIds.has(value.coachTypeId))
  ) {
    invalid('Incomplete coach layouts');
  }
}

// Builds the rules for catalogue events. Inventory and search both use them, so they always
// accept the same events. `z` and `IANAZone` are passed in, because this shared folder has no
// packages of its own.
function createCatalogValidation({ z, IANAZone }) {
  const uuid = z.uuid();
  const revision = z.number().int().positive().max(2147483647);
  const integer = z.number().int().min(0).max(2147483647);

  const date = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => {
      const parsed = new Date(value + 'T00:00:00Z');
      return (
        value.slice(0, 4) !== '0000' &&
        Number.isFinite(parsed.getTime()) &&
        parsed.toISOString().slice(0, 10) === value
      );
    });

  const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);
  const days = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
  const identity = { id: uuid, revision };

  const station = z
    .object({
      ...identity,
      code: z.string().regex(/^[A-Z0-9]{2,10}$/),
      name: z.string().min(1).max(150),
      city: z.string().min(1).max(100),
      state: z.string().min(1).max(100),
      timezone: z.string().refine((value) => IANAZone.isValidZone(value), 'Use an IANA timezone'),
      isActive: z.boolean(),
    })
    .passthrough();
  const train = z
    .object({
      ...identity,
      trainNumber: z.string().regex(/^\d{1,10}$/),
      name: z.string().min(1).max(150),
      trainType: z.string().min(1),
      status: z.enum(['ACTIVE', 'INACTIVE']),
    })
    .passthrough();
  const stop = z
    .object({
      id: uuid,
      stationId: uuid,
      stopSequence: revision,
      distanceFromOriginMeters: integer,
      station,
    })
    .passthrough()
    .refine((row) => row.stationId === row.station.id);
  const seat = z
    .object({
      id: uuid,
      seatNumber: z.string().min(1),
      seatType: z.string().min(1),
      isBookable: z.boolean(),
    })
    .passthrough();
  const layout = z
    .object({
      id: uuid,
      classCode: z.enum(['SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E']),
      seats: z.array(seat).max(160),
    })
    .passthrough();
  const coach = z
    .object({ id: uuid, coachTypeId: uuid, coachCode: z.string().min(1), position: revision })
    .passthrough();
  const timing = z
    .object({
      id: uuid,
      routeStopId: uuid,
      arrivalOffsetMinutes: integer.nullable(),
      departureOffsetMinutes: integer.nullable(),
    })
    .passthrough();
  const schedule = z
    .object({
      ...identity,
      trainId: uuid,
      routeId: uuid,
      compositionId: uuid,
      version: revision,
      status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']),
      runningDays: z
        .array(z.enum(days))
        .min(1)
        .max(7)
        .refine((value) => new Set(value).size === value.length),
      originDepartureTime: clock,
      validFrom: date,
      validUntil: date.nullable(),
      train,
      route: z.object({ id: uuid, stops: z.array(stop).max(200) }).passthrough(),
      composition: z
        .object({
          id: uuid,
          trainId: uuid,
          coaches: z.array(coach).max(30),
          coachTypes: z.array(layout).max(30),
        })
        .passthrough(),
      timings: z.array(timing).max(200),
    })
    .passthrough()
    .superRefine((row, ctx) => {
      // Adds one validation problem to the result.
      const invalid = (message) => ctx.addIssue({ code: 'custom', message });
      if (
        row.trainId !== row.train.id ||
        row.routeId !== row.route.id ||
        row.compositionId !== row.composition.id ||
        row.trainId !== row.composition.trainId
      ) {
        invalid('Mismatched schedule references');
      }

      if (row.validUntil && row.validUntil < row.validFrom) invalid('Invalid validity period');
      // Drafts may be incomplete. Only a published schedule needs a full timetable.
      if (row.status !== 'PUBLISHED') return;
      checkTimetable(row, invalid);
      checkCoaches(row.composition, invalid);
    });
  const envelope = z
    .object({
      id: uuid,
      version: z.literal(1),
      type: z.string(),
      occurredAt: z.iso.datetime({ offset: true }),
      aggregate: z
        .object({
          type: z.enum([
            'STATION',
            'TRAIN',
            'ROUTE',
            'SCHEDULE',
            'COACH_TYPE',
            'TRAIN_COMPOSITION',
          ]),
          id: uuid,
          version: revision,
        })
        .strict(),
      data: z.object(identity).passthrough(),
    })
    .strict();
  const prefixes = {
    STATION: 'station',
    TRAIN: 'train',
    ROUTE: 'route',
    SCHEDULE: 'train.schedule',
    COACH_TYPE: 'coach.type',
    TRAIN_COMPOSITION: 'train.composition',
  };

  // An event that will never be valid, so retrying it is pointless.
  class CatalogError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }

  // Checks a whole event: its shape, that its verb suits the item type, and that its ID and
  // version match the data inside.
  function validateEvent(input) {
    try {
      const event = envelope.parse(input);
      const prefix = prefixes[event.aggregate.type];

      const verbs = [
        'created',
        'updated',
        ...(['STATION', 'TRAIN'].includes(event.aggregate.type)
          ? ['deactivated']
          : ['published', 'archived', 'deleted']),
      ];

      if (
        !verbs.some((verb) => event.type === prefix + '.' + verb) ||
        event.data.id !== event.aggregate.id ||
        event.data.revision !== event.aggregate.version
      ) {
        throw new Error('Invalid event identity');
      }

      if (event.data.deleted === true) {
        if (!event.type.endsWith('.deleted')) throw new Error('Invalid tombstone');
        return event;
      }

      if (event.type.endsWith('.deleted')) throw new Error('Missing tombstone');
      const schema = { STATION: station, TRAIN: train, SCHEDULE: schedule }[event.aggregate.type];
      if (schema) event.data = schema.parse(event.data);
      return event;
    } catch {
      throw new CatalogError('INVALID_CATALOG_EVENT');
    }
  }

  return { validateEvent, CatalogError, station, train, schedule, days, date };
}

module.exports = { createCatalogValidation };
