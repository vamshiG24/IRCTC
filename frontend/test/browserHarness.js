// Disposable browser-test fixture. This file is never imported by the application.
// It sends no emails, charges no money, and never connects to project databases.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createServer as createViteServer } from 'vite';

const ids = { user: randomUUID(), schedule: randomUUID(), run: randomUUID(), train: randomUUID() };
const date = new Date();
date.setDate(date.getDate() + 2);
const originDate = date.toISOString().slice(0, 10);

const departure = originDate + 'T10:00:00+05:30';
const arrival = originDate + 'T14:00:00+05:30';

const user = {
  id: ids.user,
  firstName: 'Alex',
  lastName: 'Demo',
  email: 'alex@example.test',
  role: 'ADMIN',
  isEmailVerified: true,
  createdAt: new Date().toISOString(),
};
const stations = [
  {
    id: randomUUID(),
    type: 'STATION',
    value: 'NDLS',
    code: 'NDLS',
    name: 'New Delhi',
    label: 'New Delhi (NDLS)',
    city: 'Delhi',
    state: 'Delhi',
  },
  {
    id: randomUUID(),
    type: 'STATION',
    value: 'JP',
    code: 'JP',
    name: 'Jaipur Junction',
    label: 'Jaipur Junction (JP)',
    city: 'Jaipur',
    state: 'Rajasthan',
  },
];

const bookings = new Map();
const keys = new Map();

const catalog = {
  stations: stations.map(({ type, value, label, ...row }) => ({ ...row, isActive: true })),
  trains: [{ id: ids.train, name: 'Desert Demo Express', trainNumber: '12985', status: 'ACTIVE' }],
  routes: [],
  'coach-types': [],
  compositions: [],
  schedules: [],
};

let loggedIn = false;
let activeUser = user;

const mapSeats = ['SL', '3A'].flatMap((classCode) =>
  Array.from({ length: classCode === 'SL' ? 11 : 7 }, (_, index) => ({
    seatId: randomUUID(),
    coachCode: classCode === 'SL' ? 'S1' : 'A1',
    classCode,
    seatNumber: String(index + 1),
    seatType: ['LOWER', 'MIDDLE', 'UPPER', 'SIDE_LOWER'][index % 4],
    initialStatus:
      index === (classCode === 'SL' ? 8 : 4)
        ? 'BOOKED'
        : index === (classCode === 'SL' ? 9 : 5)
          ? 'LOCKED'
          : index === (classCode === 'SL' ? 10 : 6)
            ? 'UNAVAILABLE'
            : 'AVAILABLE',
  })),
);

function currentSeats(classCode) {
  return mapSeats
    .filter((seat) => seat.classCode === classCode)
    .map((seat) => {
      const activeBooking = [...bookings.values()].find(
        (booking) =>
          !['CANCELLED', 'FAILED', 'REFUND_PENDING'].includes(booking.state) &&
          Date.parse(booking.holdExpiresAt) > Date.now() &&
          booking.seats.some((item) => item.seatId === seat.seatId),
      );
      const status = activeBooking
        ? activeBooking.state === 'CONFIRMED'
          ? 'BOOKED'
          : 'LOCKED'
        : seat.initialStatus;

      return {
        ...seat,
        status,
        booked: status === 'BOOKED',
        locked: status === 'LOCKED',
        selectable: status === 'AVAILABLE',
      };
    });
}

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-UI-Test-Fixture': 'true',
  });
  res.end(JSON.stringify(data));
}

function error(res, status, message) {
  send(res, status, { error: { message } });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let body = {};
  try {
    let raw = '';
    for await (const part of req) raw += part;
    if (raw) body = JSON.parse(raw);
  } catch {
    return error(res, 400, 'Invalid test request');
  }

  const path = url.pathname.replace('/api/v1', '');
  if (path.startsWith('/auth/admin/signup')) {
    if (body.inviteCode !== 'Browser-test-admin-invite-code-123456789') {
      return error(res, 403, 'A valid admin invite code is required');
    }

    if (path === '/auth/admin/signup/otp') return send(res, 202, { expiresIn: 300 });
    if (path === '/auth/admin/signup') {
      return body.otp === '123456'
        ? send(res, 201, { user: { ...user, email: body.email } })
        : error(res, 400, 'Verification code is invalid or expired');
    }
  }

  if (path === '/auth/me') {
    return loggedIn ? send(res, 200, { user: activeUser }) : error(res, 401, 'Please sign in');
  }

  if (path === '/auth/refresh') {
    return loggedIn ? send(res, 200, {}) : error(res, 401, 'Please sign in');
  }

  if (path === '/auth/google/challenge') {
    return error(res, 503, 'Google is disabled in UI fixtures');
  }

  if (path === '/auth/signup/otp') {
    return send(res, 202, { message: 'Fixture code is 123456', expiresIn: 300 });
  }

  if (path === '/auth/signup') {
    return body.otp === '123456'
      ? send(res, 201, { user })
      : error(res, 400, 'Invalid verification code');
  }

  if (path === '/auth/login') {
    if (body.password !== 'BrowserTestPassword123!') {
      return error(res, 401, 'Invalid email or password');
    }

    loggedIn = true;
    activeUser =
      body.email === 'traveller@example.test' ? { ...user, email: body.email, role: 'USER' } : user;
    return send(res, 200, { user: activeUser });
  }

  if (path === '/auth/logout') {
    loggedIn = false;
    return send(res, 200, {});
  }

  if (path === '/search/locations') {
    return send(res, 200, {
      data: stations.filter((s) =>
        JSON.stringify(s)
          .toLowerCase()
          .includes((url.searchParams.get('q') || '').toLowerCase()),
      ),
    });
  }

  if (path === '/search/trains') {
    return send(res, 200, {
      data:
        url.searchParams.get('from') === 'NDLS' && url.searchParams.get('to') === 'JP'
          ? [
              {
                scheduleId: ids.schedule,
                scheduleVersion: 1,
                train: {
                  id: ids.train,
                  trainNumber: '12985',
                  name: 'Desert Demo Express',
                  trainType: 'EXPRESS',
                },
                classes: ['SL', '3A'],
                journeyPagination: { page: 1, limit: 20, total: 1 },
                journeys: [
                  {
                    id: 'fixture-journey',
                    originDate,
                    from: { code: 'NDLS', name: 'New Delhi', stopSequence: 1, departure },
                    to: { code: 'JP', name: 'Jaipur Junction', stopSequence: 2, arrival },
                    durationMinutes: 240,
                    distanceKm: 280,
                    availability: {
                      status: 'CACHED',
                      source: 'SEARCH_CACHE',
                      runId: ids.run,
                      classes: [
                        { classCode: 'SL', status: 'CACHED', available: 8 },
                        { classCode: '3A', status: 'CACHED', available: 4 },
                      ],
                    },
                  },
                ],
              },
            ]
          : [],
      pagination: { page: 1, limit: 10, total: 1 },
    });
  }

  if (path === '/inventory/availability' || path === '/inventory/seat-map') {
    return send(res, 200, {
      data: {
        runId: ids.run,
        scheduleId: ids.schedule,
        originDate,
        trainNumber: '12985',
        saleOpen: true,
        status: 'OPEN',
        asOf: new Date().toISOString(),
        coaches: [url.searchParams.get('classCode') || 'SL'].map((classCode) => ({
          coachCode: classCode === 'SL' ? 'S1' : 'A1',
          position: 1,
          classCode,
          seats: currentSeats(classCode),
        })),
        from: { code: 'NDLS', name: 'New Delhi', sequence: 1, departureAt: departure },
        to: { code: 'JP', name: 'Jaipur Junction', sequence: 2, arrivalAt: arrival },
        classes: [
          {
            classCode: 'SL',
            available: currentSeats('SL').filter((seat) => seat.selectable).length,
          },
          {
            classCode: '3A',
            available: currentSeats('3A').filter((seat) => seat.selectable).length,
          },
        ],
      },
    });
  }

  if (!loggedIn) return error(res, 401, 'Please sign in');
  if (path === '/bookings/fares') {
    if (req.method === 'POST') return send(res, 201, { data: { ...body, id: randomUUID() } });
    return send(res, 200, { data: [] });
  }

  if (path.startsWith('/admin/')) {
    const [, , resource, id, action] = path.split('/');
    const rows = catalog[resource];
    if (!rows) return error(res, 404, 'Unknown resource');
    if (req.method === 'POST' && !id) {
      const row = { ...body, id: randomUUID(), revision: 1, isActive: true };
      rows.push(row);
      return send(res, 201, { data: row });
    }

    if (id) {
      const row = rows.find((r) => r.id === id);
      return row ? send(res, 200, { data: row }) : error(res, 404, 'Not found');
    }

    return send(res, 200, { data: rows, pagination: { page: 1, limit: 15, total: rows.length } });
  }

  if (path === '/bookings' && req.method === 'POST') {
    const key = req.headers['idempotency-key'];
    if (!key) return error(res, 400, 'Missing request key');
    if (keys.has(key)) {
      return send(res, 200, { data: bookings.get(keys.get(key)), meta: { replayed: true } });
    }

    const chosen = (body.requestedSeatIds || []).map((id) =>
      currentSeats(body.classCode).find((seat) => seat.seatId === id),
    );

    if (
      chosen.length !== body.passengers.length ||
      new Set(body.requestedSeatIds).size !== chosen.length ||
      chosen.some((seat) => !seat?.selectable)
    ) {
      return error(res, 409, 'Selected seats are no longer available. Refresh and choose again.');
    }

    const id = randomUUID();
    const amount = 30000 * body.passengers.length;

    const booking = {
      ...body,
      id,
      state: 'RESERVING',
      paymentState: 'PENDING',
      amountPaise: amount,
      currency: 'INR',
      revision: 1,
      createdAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 300000).toISOString(),
      holdExpiresAt: new Date(Date.now() + 300000).toISOString(),
      pnr: null,
      journey: {
        trainNumber: '12985',
        fromCode: 'NDLS',
        toCode: 'JP',
        boardingAt: departure,
        arrivalAt: arrival,
        fare: { perPassengerPaise: 30000 },
      },
      seats: chosen.map((seat, i) => ({
        passengerIndex: i,
        seatId: seat.seatId,
        coachCode: seat.coachCode,
        seatNumber: seat.seatNumber,
        seatType: seat.seatType,
      })),
      polls: 0,
    };

    bookings.set(id, booking);
    keys.set(key, id);
    return send(res, 202, { data: booking, meta: { replayed: false } });
  }

  if (path === '/bookings') {
    return send(res, 200, { data: [...bookings.values()], pagination: { page: 1, limit: 10 } });
  }

  if (path.startsWith('/payments/bookings/')) {
    const [, , , id, action] = path.split('/');
    const row = bookings.get(id);
    if (!row) return error(res, 404, 'Not found');
    if (action === 'mock') {
      row.state = body.outcome === 'success' ? 'CONFIRMING' : 'COMPENSATING';
      row.paymentState = body.outcome === 'success' ? 'SUCCEEDED' : 'FAILED';
      row.polls = 0;
      return send(res, 200, { simulated: true, mode: 'MOCK' });
    }

    return send(res, 200, {
      data: {
        bookingId: id,
        mode: 'MOCK',
        status: 'READY',
        amountPaise: row.amountPaise,
        currency: 'INR',
      },
    });
  }

  if (path.startsWith('/bookings/')) {
    const [, , id, action] = path.split('/');
    const row = bookings.get(id);
    if (!row) return error(res, 404, 'Booking not found');
    if (action === 'cancel') {
      if (body.expectedRevision !== row.revision) return error(res, 409, 'Revision conflict');
      row.state = 'COMPENSATING';
      row.cancelRequested = true;
      row.polls = 0;
      row.revision++;
      return send(res, 202, { data: row });
    }

    if (action === 'ticket') {
      return row.state === 'CONFIRMED'
        ? send(res, 200, { demo: true, data: row })
        : error(res, 409, 'Not confirmed');
    }

    row.polls++;
    if (row.state === 'RESERVING') {
      row.state = 'AWAITING_PAYMENT';
    } else if (row.state === 'CONFIRMING' && row.polls >= 2) {
      row.state = 'CONFIRMED';
      row.pnr = '1000000001';
      row.revision++;
    } else if (row.state === 'COMPENSATING' && row.polls >= 2) {
      row.state = row.paymentState === 'SUCCEEDED' ? 'REFUND_PENDING' : 'CANCELLED';
      row.polls = 0;
    } else if (row.state === 'REFUND_PENDING' && row.polls >= 2) {
      row.state = 'CANCELLED';
      row.paymentState = 'REFUNDED';
      row.revision++;
    }

    return send(res, 200, { data: row });
  }

  error(res, 404, 'Fixture endpoint not found');
});

await new Promise((resolve) => server.listen(5200, '127.0.0.1', resolve));

const vite = await createViteServer({
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:5200' } },
  },
});

await vite.listen();
console.log(
  'Disposable UI fixture: http://localhost:5174 · password BrowserTestPassword123! · OTP 123456',
);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await vite.close();
    server.close();
  });
}
