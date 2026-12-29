const { z } = require('zod');

// Required text with a maximum length.
const text = (max) => z.string().trim().min(1).max(max);
const integer = z.number().int().min(0).max(2147483647);
const positive = integer.min(1);
const uuid = z.uuid();
const weekdays = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

const classes = {
  SL: 'SLEEPER',
  '3A': 'AC_3_TIER',
  '2A': 'AC_2_TIER',
  '1A': 'AC_FIRST_CLASS',
  CC: 'AC_CHAIR_CAR',
  '2S': 'SECOND_SITTING',
  EC: 'EXECUTIVE_CHAIR_CAR',
  '3E': 'AC_3_TIER_ECONOMY',
};
const classCode = z
  .enum([...Object.keys(classes), ...Object.values(classes)])
  .transform((value) => classes[value] || value);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(value + 'T00:00:00Z');
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid YYYY-MM-DD date')
  .transform((value) => new Date(value + 'T00:00:00Z'));
const time = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/)
  .transform(
    (value) => new Date('1970-01-01T' + (value.length === 5 ? value + ':00' : value) + 'Z'),
  );

// Checks that no two rows have the same value for a field.
const unique = (rows, key) => new Set(rows.map((row) => row[key])).size === rows.length;

const stop = z
  .object({ stationId: uuid, stopSequence: positive, distanceFromOriginMeters: integer })
  .strict();
const seat = z
  .object({
    seatNumber: text(10),
    seatType: z.enum(['LOWER', 'MIDDLE', 'UPPER', 'SIDE_LOWER', 'SIDE_UPPER', 'SEAT']),
    isBookable: z.boolean().default(true),
  })
  .strict();
const coach = z
  .object({
    coachTypeId: uuid,
    coachCode: text(10)
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/)),
    position: positive,
  })
  .strict();
const timing = z
  .object({
    routeStopId: uuid,
    arrivalOffsetMinutes: integer.nullable(),
    departureOffsetMinutes: integer.nullable(),
  })
  .strict()
  .refine(
    (row) => row.arrivalOffsetMinutes !== null || row.departureOffsetMinutes !== null,
    'A timing needs arrival or departure',
  )
  .refine(
    (row) =>
      row.arrivalOffsetMinutes === null ||
      row.departureOffsetMinutes === null ||
      row.departureOffsetMinutes >= row.arrivalOffsetMinutes,
    'Departure must not precede arrival',
  );
const arrays = {
  stops: z
    .array(stop)
    .max(200)
    .refine((rows) => unique(rows, 'stopSequence'), 'Stop sequences must be unique'),
  seats: z
    .array(seat)
    .max(160)
    .refine((rows) => unique(rows, 'seatNumber'), 'Seat numbers must be unique'),
  coaches: z
    .array(coach)
    .max(30)
    .refine(
      (rows) => unique(rows, 'coachCode') && unique(rows, 'position'),
      'Coach codes and positions must be unique',
    ),
  timings: z
    .array(timing)
    .max(200)
    .refine((rows) => unique(rows, 'routeStopId'), 'Each stop needs one timing'),
};
const stationFields = {
  code: text(10)
    .transform((value) => value.toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{2,10}$/)),
  name: text(150),
  city: text(100),
  state: text(100),
  timezone: text(64),
  isActive: z.boolean(),
};
const trainFields = {
  trainNumber: z.string().regex(/^[0-9]{1,10}$/),
  name: text(150),
  trainType: z.enum(['EXPRESS', 'SUPERFAST', 'PASSENGER', 'INTERCITY', 'SUBURBAN', 'OTHER']),
  status: z.enum(['ACTIVE', 'INACTIVE']),
};

const routeFields = { name: text(150), stops: arrays.stops };
const typeFields = { name: text(100), classCode, seats: arrays.seats };
const compositionFields = { coaches: arrays.coaches };

const scheduleFields = {
  routeId: uuid,
  compositionId: uuid,
  runningDays: z
    .array(z.enum(weekdays))
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length, 'Running days must be unique'),
  originDepartureTime: time,
  validFrom: date,
  validUntil: date.nullable(),
  timings: arrays.timings,
};

// Turns the fields of a create request into an update request: every field is optional, but the
// revision is required so that old pages cannot overwrite newer changes.
function patch(fields) {
  return z
    .object({
      ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value.optional()])),
      expectedRevision: positive,
    })
    .strict()
    .refine((value) => Object.keys(value).length > 1, 'Provide at least one field to update');
}

const definitions = {
  stations: {
    create: z
      .object({
        ...stationFields,
        timezone: stationFields.timezone.default('Asia/Kolkata'),
        isActive: stationFields.isActive.default(true),
      })
      .strict(),
    patch: patch(stationFields),
  },
  trains: {
    create: z.object({ ...trainFields, status: trainFields.status.default('ACTIVE') }).strict(),
    patch: patch(trainFields),
  },
  routes: {
    create: z
      .object({
        routeCode: text(40),
        version: positive,
        ...routeFields,
        stops: arrays.stops.default([]),
      })
      .strict(),
    patch: patch(routeFields),
  },
  'coach-types': {
    create: z
      .object({
        code: text(40),
        layoutVersion: positive,
        ...typeFields,
        seats: arrays.seats.default([]),
      })
      .strict(),
    patch: patch(typeFields),
  },
  compositions: {
    create: z
      .object({
        trainId: uuid,
        version: positive,
        ...compositionFields,
        coaches: arrays.coaches.default([]),
      })
      .strict(),
    patch: patch(compositionFields),
  },
  schedules: {
    create: z
      .object({
        trainId: uuid,
        version: positive,
        ...scheduleFields,
        validUntil: date.nullable().default(null),
        timings: arrays.timings.default([]),
      })
      .strict(),
    patch: patch(scheduleFields),
  },
};

const action = z.object({ expectedRevision: positive }).strict();

const query = z
  .object({
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    q: text(100).optional(),
    trainId: uuid.optional(),
    routeId: uuid.optional(),
    status: z.enum(['ACTIVE', 'INACTIVE', 'DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(),
    isActive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  })
  .strict();

module.exports = { definitions, action, query, uuid, classes };
