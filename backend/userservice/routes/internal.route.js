const express = require('express');
const prisma = require('../config/prisma');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');
const router = express.Router();

// Not exposed by the public gateway route allowlist. Read the authoritative role,
// never the twelve-hour profile cache or a client-supplied role claim/header.
router.get('/auth/authorization', requireGatewayUser, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.auth.userId },
      select: { id: true, role: true, isEmailVerified: true },
    });

    if (!user || !user.isEmailVerified) {
      return res.status(401).json({ error: { message: 'Account is no longer authorized' } });
    }

    res.set('Cache-Control', 'no-store');
    return res.json({ userId: user.id, role: user.role });
  } catch (error) {
    return next(error);
  }
});

// Gives the booking service a user's email address when it needs to send a message.
router.get('/users/:id/contact', async (req, res, next) => {
  if (!req.gatewayVerified) return res.sendStatus(403);
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.sendStatus(400);
  try {
    const user = await prisma.user.findFirst({
      where: { id: req.params.id, isEmailVerified: true },
      select: { email: true },
    });

    res.set('Cache-Control', 'no-store');
    if (!user) {
      return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    }

    return res.json(user);
  } catch (error) {
    return next(error);
  }
});
module.exports = router;
