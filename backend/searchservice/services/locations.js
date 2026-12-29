const { z } = require('zod');

// City membership comes from catalogue metadata, never from fuzzy query text.
// Include the state so cities with the same name do not share stations.
function normalize(value) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// One key per city and state, so "All stations in Mumbai" can be searched as a single value.
function cityKey(city, state) {
  return (
    'city:' + Buffer.from(JSON.stringify([normalize(city), normalize(state)])).toString('base64url')
  );
}

const cityValue = z
  .string()
  .max(4096)
  .refine((value) => {
    try {
      if (!/^city:[A-Za-z0-9_-]+$/.test(value)) return false;
      const parts = JSON.parse(Buffer.from(value.slice(5), 'base64url').toString('utf8'));
      return (
        Array.isArray(parts) &&
        parts.length === 2 &&
        parts.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 1000) &&
        cityKey(...parts) === value
      );
    } catch {
      return false;
    }
  }, 'Use a city value returned by location autocomplete');
const locationValue = z.union([
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{2,10}$/),
  cityValue,
]);

// Tells a city key and a station code apart.
function selector(value) {
  return value.startsWith('city:') ? { kind: 'city', value } : { kind: 'station', value };
}

// Checks whether a stop is the chosen station, or lies in the chosen city.
function matches(stop, selection) {
  return (selection.kind === 'city' ? stop.cityKey : stop.code) === selection.value;
}

module.exports = { cityKey, locationValue, selector, matches };
