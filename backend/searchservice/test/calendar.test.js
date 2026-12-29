const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { originDeparture, departuresOnDate } = require('../services/calendar');
const { validateEvent, CatalogError } = require('../services/catalogValidation');
const { fixture, event } = require('./fixtures');

const schedule = (overrides = {}) => ({
  originClock: '23:30:00',
  originTimezone: 'Asia/Kolkata',
  runningDays: [1],
  validFrom: '2030-01-01',
  validUntil: '2030-12-31',
  ...overrides,
});

describe('boarding-date calendar and catalogue validation', () => {
  it('anchors overnight boarding to the previous origin departure date', () => {
    const rows = departuresOnDate(
      schedule(),
      { departureOffsetMinutes: 95, timezone: 'Asia/Kolkata' },
      '2030-01-08',
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].originDate, '2030-01-07');
    assert.equal(rows[0].boarding.toISO(), '2030-01-08T01:05:00.000+05:30');
  });
  it('applies validity to the origin date including its last operating day', () => {
    assert.equal(
      departuresOnDate(
        schedule({ validUntil: '2030-01-07' }),
        { departureOffsetMinutes: 95, timezone: 'Asia/Kolkata' },
        '2030-01-08',
      ).length,
      1,
    );
    assert.equal(
      departuresOnDate(
        schedule({ validUntil: '2030-01-06' }),
        { departureOffsetMinutes: 95, timezone: 'Asia/Kolkata' },
        '2030-01-08',
      ).length,
      0,
    );
  });
  it('handles daylight-saving changes as elapsed minutes', () => {
    const value = schedule({
      originTimezone: 'America/New_York',
      runningDays: [6],
      validFrom: '2026-03-01',
      validUntil: '2026-03-31',
    });
    const rows = departuresOnDate(
      value,
      { departureOffsetMinutes: 150, timezone: 'America/New_York' },
      '2026-03-08',
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].originDate, '2026-03-07');
    assert.equal(rows[0].boarding.toISO(), '2026-03-08T03:00:00.000-04:00');
  });
  it('handles boarding on a local date before the origin date across timezone boundaries', () => {
    const rows = departuresOnDate(
      schedule({ originTimezone: 'America/New_York', originClock: '00:15:00' }),
      { departureOffsetMinutes: 30, timezone: 'America/Chicago' },
      '2030-01-06',
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].originDate, '2030-01-07');
  });
  it('chooses the earlier offset for an ambiguous origin clock', () => {
    assert.equal(
      originDeparture('2026-11-01', '01:30:00', 'America/New_York').toUTC().toISO(),
      '2026-11-01T05:30:00.000Z',
    );
  });
  it('validates a complete self-contained published schedule and stable entity identity', () => {
    const data = fixture();
    const input = event('SCHEDULE', data.schedule, 'published');
    assert.equal(validateEvent(input).aggregate.id, data.schedule.id);
    input.data.revision++;
    assert.throws(() => validateEvent(input), CatalogError);
  });
  it('rejects malformed timetables, foreign references, unsupported versions, and invalid JSON shapes', () => {
    for (const change of [
      (value) => {
        value.version = 2;
      },
      (value) => {
        value.data.routeId = fixture().route.id;
      },
      (value) => {
        value.data.timings = [];
      },
      (value) => {
        value.data.route.stops[1].station.timezone = 'Bad/Zone';
      },
      (value) => {
        value.data.timings[1].arrivalOffsetMinutes = 500;
      },
    ]) {
      const input = event('SCHEDULE', fixture().schedule, 'published');
      change(input);
      assert.throws(() => validateEvent(input), CatalogError);
    }
  });
  it('supports deletion tombstones and rejects accidental tombstones on update events', () => {
    const data = fixture().schedule;
    const tombstone = { id: data.id, revision: 3, deleted: true };
    assert.equal(validateEvent(event('SCHEDULE', tombstone, 'deleted')).data.deleted, true);
    assert.throws(() => validateEvent(event('SCHEDULE', tombstone, 'updated')), CatalogError);
  });
});
