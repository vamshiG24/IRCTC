const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { departure, dates, operating } = require('../services/calendar');
const { fixture } = require('./fixtures');
const { validateEvent } = require('../services/catalogValidation');
const { event } = require('./fixtures');
describe('inventory operating dates and layout validation', () => {
  it('creates separate origin dates only on valid operating weekdays', () => {
    const { schedule } = fixture();
    const found = dates(schedule, 'Asia/Kolkata', new Date('2030-01-06T12:00:00Z'), 7);
    assert.deepEqual(found, ['2030-01-07']);
    assert.equal(operating(schedule, '2029-12-31', 'Asia/Kolkata'), false);
  });
  it('retains the earlier DST overlap offset and uses elapsed minutes across spring-forward', () => {
    assert.equal(departure('2026-11-01', '01:30:00', 'America/New_York').offset, -240);
    assert.equal(
      departure('2026-03-07', '23:30:00', 'America/New_York').plus({ minutes: 155 }).toISO(),
      '2026-03-08T03:05:00.000-04:00',
    );
  });
  it('looks back for multi-day runs still travelling when a new service boots', () => {
    const { schedule } = fixture();
    schedule.timings[2].arrivalOffsetMinutes = 3000;
    assert.ok(
      dates(schedule, 'Asia/Kolkata', new Date('2030-01-09T00:00:00Z'), 7).includes('2030-01-07'),
    );
  });
  it('rejects duplicate seat labels, coach positions, and unbounded timetable offsets', () => {
    const g = fixture();
    g.composition.coachTypes[0].seats[1].seatNumber = '1';
    assert.throws(() => validateEvent(event('SCHEDULE', g.schedule, 'published')));
    const h = fixture();
    h.composition.coaches[1].position = 1;
    assert.throws(() => validateEvent(event('SCHEDULE', h.schedule, 'published')));
    const k = fixture();
    k.schedule.timings[2].arrivalOffsetMinutes = 43201;
    assert.throws(() => validateEvent(event('SCHEDULE', k.schedule, 'published')));
  });
});
