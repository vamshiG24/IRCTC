const express = require('express');

const {
  updateProfile,
  changePassword,
  listSessions,
  revokeOneSession,
  logoutAll,
  deleteAccount,
  listUsers,
  getUserById,
  deleteUserById,
} = require('../controllers/user.controller');

const createAuthRateLimiter = require('../middleware/authRateLimit');
const { requireGatewayUser, requireGatewayAdmin } = require('../../shared/gatewayIdentity');
const trustedOrigin = require('../middleware/trustedOrigin');

const router = express.Router();

router.use(trustedOrigin);

// Authenticated user self-management routes
router.patch('/me', requireGatewayUser, createAuthRateLimiter('user-update', 30), updateProfile);
router.post(
  '/me/password',
  requireGatewayUser,
  createAuthRateLimiter('password-change', 10),
  changePassword,
);
router.get('/me/sessions', requireGatewayUser, listSessions);
router.delete(
  '/me/sessions/:sessionId',
  requireGatewayUser,
  createAuthRateLimiter('session-revoke', 30),
  revokeOneSession,
);
router.post(
  '/me/logout-all',
  requireGatewayUser,
  createAuthRateLimiter('logout-all', 10),
  logoutAll,
);
router.delete('/me', requireGatewayUser, createAuthRateLimiter('account-delete', 5), deleteAccount);

// Admin-only user management routes
router.get('/', requireGatewayUser, requireGatewayAdmin, listUsers);
router.get('/:id', requireGatewayUser, requireGatewayAdmin, getUserById);
router.delete('/:id', requireGatewayUser, requireGatewayAdmin, deleteUserById);

module.exports = router;
