const express = require('express');
const prisma = require('../config/prisma');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');
const router = express.Router();

// Not exposed by the public gateway route allowlist. Read the authoritative role,
// never the twelve-hour profile cache or a client-supplied role claim/header.
router.get('/auth/authorization', requireGatewayUser, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { id: true, role: true, isEmailVerified: true } });
    if (!user || !user.isEmailVerified) return res.status(401).json({ error: { message: 'Account is no longer authorized' } });
    res.set('Cache-Control', 'no-store');
    return res.json({ userId: user.id, role: user.role });
  } catch (error) { return next(error); }
});
module.exports = router;
