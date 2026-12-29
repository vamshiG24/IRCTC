export const travelClasses = {
  SL: 'Sleeper',
  '3A': 'AC 3 Tier',
  '2A': 'AC 2 Tier',
  '1A': 'First AC',
  CC: 'AC Chair Car',
  '2S': 'Second Sitting',
  EC: 'Executive Chair',
  '3E': 'AC 3 Economy',
};

// Today's date plus some days, as "2027-01-31" in the user's time zone.
export function localDate(offset = 0) {
  const value = new Date();
  value.setDate(value.getDate() + offset);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

// Shows paise as rupees.
export const money = (value) =>
  value == null
    ? 'Pending'
    : new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: 'INR',
        maximumFractionDigits: 2,
      }).format(value / 100);

// Shows a date such as "31 Jan". A plain date is read as noon, so a time zone cannot move it to
// another day.
export function dateLabel(value, options = {}) {
  if (!value) return 'To be confirmed';
  const date = new Date(value.length === 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(+date)
    ? 'To be confirmed'
    : new Intl.DateTimeFormat('en-IN', {
        day: 'numeric',
        month: 'short',
        ...options,
      }).format(date);
}

// Shows a time in Indian time, wherever the user is.
export function timeLabel(value) {
  return value
    ? new Intl.DateTimeFormat('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'Asia/Kolkata',
      }).format(new Date(value))
    : '—';
}

// Shows minutes as "2h 5m".
export const duration = (minutes) => `${Math.floor(minutes / 60)}h ${minutes % 60}m`;

// Turns a booking state into words for the user.
export const labelState = (value) =>
  ({
    RESERVING: 'Finding your seats',
    AWAITING_PAYMENT: 'Awaiting payment',
    CONFIRMING: 'Confirming your seats',
    CONFIRMED: 'Confirmed',
    COMPENSATING: 'Cancelling',
    REFUND_PENDING: 'Refund in progress',
    CANCELLED: 'Cancelled',
    FAILED: 'Couldn’t reserve seats',
  })[value] ||
  value?.replaceAll('_', ' ') ||
  'Pending';

// Gives each booking attempt one ID. Sending it again returns the same booking instead of creating
// a second one.
export function bookingRequestKey(storage, fingerprint, createId = () => crypto.randomUUID()) {
  // Keep the same key after an ambiguous network response, including a page reload.
  const key = `irctc:booking-request:${fingerprint}`;
  const existing = storage.getItem(key);
  if (existing) return existing;
  const id = createId();
  storage.setItem(key, id);
  return id;
}

// Allows only paths inside this app after login. Otherwise a link could send users to a fake site.
export function safeReturnPath(value) {
  return typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !/[\\\u0000-\u0020]/.test(value) &&
    !/^\/(login|signup|admin\/(login|signup))([/?#]|$)/i.test(value)
    ? value
    : '/journeys';
}
