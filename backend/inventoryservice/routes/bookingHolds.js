const { Router } = require('express');
const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { createHoldService } = require('../services/holds');

// Private routes the booking service uses to hold, confirm and release seats. Protected by their
// own key.
module.exports = ({ prisma, config, now }) => {
  const router = Router();
  const holds = createHoldService({ prisma, holdSeconds: config.bookingHoldSeconds, now });
  // Checks the shared key. The constant-time comparison reveals nothing about how close a guess
  // was.
  router.use((req, res, next) => {
    const expected = config.bookingInventorySecret;
    const actual = req.get('X-Booking-Service-Key');

    if (!expected || expected.length < 32) {
      return res.status(503).json({ error: { message: 'Booking integration is not configured' } });
    }

    if (
      typeof actual !== 'string' ||
      Buffer.byteLength(actual) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
    ) {
      return res
        .status(403)
        .json({ error: { message: 'Booking service authentication required' } });
    }

    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(express.json({ limit: '4kb' }));

  // Wraps a route: sends the result as JSON, and passes failures to the error handler.
  const handle = (fn) => async (req, res, next) => {
    try {
      res.json({ data: await fn(req) });
    } catch (error) {
      next(error);
    }
  };

  // Holds seats for a booking.
  router.post(
    '/:id/hold',
    handle((req) => holds.create(req.params.id, req.body)),
  );
  // Confirms the held seats after payment.
  router.post(
    '/:id/confirm',
    handle((req) => holds.confirm(req.params.id, req.body)),
  );
  // Gives the seats back.
  router.post(
    '/:id/release',
    handle((req) => holds.release(req.params.id, req.body)),
  );
  // Returns the current hold of a booking.
  router.get(
    '/:id/hold',
    handle((req) => holds.get(req.params.id, req.query.userId)),
  );
  return router;
};
