import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { api, ApiError } from '../src/lib/api.js';
import { bookingRequestKey, safeReturnPath } from '../src/lib/format.js';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

beforeEach(() => {
  globalThis.window = new EventTarget();
});
after(() => {
  globalThis.fetch = originalFetch;
  globalThis.window = originalWindow;
});

const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

test('concurrent expired access requests share one refresh and keep cookie authentication', async () => {
  let refreshed = false;
  let refreshes = 0;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/auth/refresh')) {
      refreshes++;
      await new Promise((r) => setTimeout(r, 10));
      refreshed = true;
      return json({ message: 'refreshed' });
    }

    return refreshed ? json({ data: { ok: true } }) : json({ error: { message: 'expired' } }, 401);
  };

  const [a, b] = await Promise.all([api('/bookings/a'), api('/bookings/b')]);
  assert.equal(a.data.ok, true);
  assert.equal(b.data.ok, true);
  assert.equal(refreshes, 1);
  assert.ok(requests.every((r) => r.options.credentials === 'include'));
});
test('a booking retry after refresh retains the exact body and idempotency key', async () => {
  const writes = [];
  let refreshed = false;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/auth/refresh')) {
      refreshed = true;
      return json({});
    }

    writes.push(options);
    return refreshed ? json({ data: { id: 'same-booking' } }) : json({}, 401);
  };

  const body = { runId: 'run', passengers: [{ name: 'Demo Traveller' }] };
  await api('/bookings', { method: 'POST', body, headers: { 'Idempotency-Key': 'stable-id' } });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body, writes[1].body);
  assert.equal(writes[0].headers['Idempotency-Key'], writes[1].headers['Idempotency-Key']);
});
test('an ambiguous network failure never automatically repeats a write', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new TypeError('network down');
  };

  await assert.rejects(
    api('/bookings', { method: 'POST', body: {} }),
    (e) => e instanceof ApiError && e.status === 0,
  );
  assert.equal(calls, 1);
});
test('failed refresh clears the UI session instead of leaving stale protected screens', async () => {
  let cleared = 0;
  window.addEventListener('irctc:session-expired', () => cleared++);
  globalThis.fetch = async () => json({}, 401);
  await assert.rejects(api('/bookings'), (e) => e.status === 401);
  assert.equal(cleared, 1);
});
test('an invalid password does not trigger a token refresh', async () => {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return json({ error: { message: 'Invalid email or password' } }, 401);
  };

  await assert.rejects(
    api('/auth/login', { method: 'POST', body: {}, refresh: false }),
    /Invalid email or password/,
  );
  assert.deepEqual(urls, ['/api/v1/auth/login']);
});
test('an authentication outage does not incorrectly erase a still-valid UI session', async () => {
  let cleared = 0;
  window.addEventListener('irctc:session-expired', () => cleared++);
  globalThis.fetch = async (url) =>
    url.endsWith('/auth/refresh')
      ? json({ error: { message: 'Temporarily unavailable' } }, 503)
      : json({}, 401);
  await assert.rejects(api('/bookings'), (e) => e.status === 503);
  assert.equal(cleared, 0);
});
test('OTP rate limits retain retry time and the user-facing server message', async () => {
  globalThis.fetch = async () =>
    json({ error: { message: 'Wait before requesting another code' } }, 429, {
      'Retry-After': '42',
    });
  await assert.rejects(
    api('/auth/signup/otp', { method: 'POST', body: {}, refresh: false }),
    (e) => e.status === 429 && e.retryAfter === 42,
  );
});
test('ambiguous booking requests keep the key across reloads while different owners/details remain separate', () => {
  const values = new Map();

  const storage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
  };

  assert.equal(
    bookingRequestKey(storage, 'owner-one-request', () => 'first-key'),
    'first-key',
  );
  assert.equal(
    bookingRequestKey(storage, 'owner-one-request', () => 'new-key'),
    'first-key',
  );
  assert.equal(
    bookingRequestKey(storage, 'owner-two-request', () => 'other-key'),
    'other-key',
  );
});
test('sign-in return paths cannot redirect to another origin or an auth loop', () => {
  for (const value of [
    'https://example.com',
    '//example.com',
    '/\\example.com',
    '/login?next=/login',
    '/signup',
    '/admin/login?next=/admin',
    '/ADMIN/LOGIN',
    '/admin/signup',
    '/admin/signup?next=/admin',
    '/\n/example.com',
    null,
  ]) {
    assert.equal(safeReturnPath(value), '/journeys');
  }

  assert.equal(safeReturnPath('/book?classCode=SL'), '/book?classCode=SL');
  assert.equal(safeReturnPath('/admin'), '/admin');
});
