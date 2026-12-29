const { z } = require('zod');
const { IANAZone } = require('luxon');
const shared = require('../../shared/catalogValidation').createCatalogValidation({ z, IANAZone });

// Adds rules that only inventory needs: a published schedule must not be too long and must have
// usable coaches and seats.
function validateEvent(input) {
  const event = shared.validateEvent(input);
  const data = event.data;
  if (event.aggregate.type === 'SCHEDULE' && !data.deleted && data.status === 'PUBLISHED') {
    // Rejects the event for good.
    const invalid = () => {
      throw new shared.CatalogError('INVALID_INVENTORY_LAYOUT');
    };

    if (
      data.timings.some(
        (time) =>
          Math.max(time.arrivalOffsetMinutes || 0, time.departureOffsetMinutes || 0) > 43200,
      )
    ) {
      invalid();
    }

    const layouts = new Map(data.composition.coachTypes.map((layout) => [layout.id, layout]));
    if (layouts.size !== data.composition.coachTypes.length) invalid();
    if (
      new Set(data.composition.coaches.map((coach) => coach.position)).size !==
      data.composition.coaches.length
    ) {
      invalid();
    }

    for (const coach of data.composition.coaches) {
      if (coach.coachCode.length > 10 || !Number.isInteger(coach.position) || coach.position < 1) {
        invalid();
      }

      const layout = layouts.get(coach.coachTypeId);
      if (
        !layout ||
        new Set(layout.seats.map((seat) => seat.seatNumber)).size !== layout.seats.length
      ) {
        invalid();
      }

      if (layout.seats.some((seat) => seat.seatNumber.length > 10 || seat.seatType.length > 20)) {
        invalid();
      }
    }
  }

  return event;
}

module.exports = { ...shared, validateEvent };
