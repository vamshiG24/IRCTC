const { DateTime } = require('luxon');
const { days } = require('./catalogValidation');

// Finds the exact moment a train leaves its first station.
function originDeparture(date, clock, zone) {
  const value = DateTime.fromISO(date + 'T' + clock, { zone });
  if (!value.isValid) throw new Error('Invalid timetable timezone');
  // Match java.time's earlier offset during a daylight-saving overlap.
  return value.getPossibleOffsets().sort((a, b) => a.toMillis() - b.toMillis())[0];
}

// Finds the runs that pass a stop on a given date. An overnight train that left yesterday can
// reach this stop today, so nearby origin dates are checked too.
function departuresOnDate(schedule, stop, boardingDate) {
  const day = Math.floor(stop.departureOffsetMinutes / 1440);
  const result = [];
  const boardDate = DateTime.fromISO(boardingDate, { zone: 'UTC' });
  for (let difference = day - 2; difference <= day + 2; difference++) {
    const date = boardDate.minus({ days: difference }).toISODate();
    if (date < schedule.validFrom || (schedule.validUntil && date > schedule.validUntil)) continue;
    const departure = originDeparture(date, schedule.originClock, schedule.originTimezone);
    if (!schedule.runningDays.includes(departure.weekday)) continue;

    const boarding = departure
      .plus({ minutes: stop.departureOffsetMinutes })
      .setZone(stop.timezone);

    if (boarding.toISODate() === boardingDate) {
      result.push({ originDate: date, originDeparture: departure, boarding });
    }
  }

  return result;
}

// Turns day names into numbers, where Monday is 1.
function weekdayNumbers(values) {
  return values.map((value) => days.indexOf(value) + 1);
}

module.exports = { originDeparture, departuresOnDate, weekdayNumbers };
