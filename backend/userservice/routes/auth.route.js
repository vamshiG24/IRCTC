const express = require('express');

const {
  sendSignupOtp,
  signup,
  sendAdminSignupOtp,
  adminSignup,
  login,
  refresh,
  logout,
  me,
} = require('../controllers/auth.controller');

const createAuthRateLimiter = require('../middleware/authRateLimit');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');
const trustedOrigin = require('../middleware/trustedOrigin');
const { googleChallenge, googleLogin } = require('../controllers/google.controller');
const { requestPasswordResetOtp, resetPassword } = require('../controllers/user.controller');

const router = express.Router();

router.use(trustedOrigin);

router.post('/signup/otp', createAuthRateLimiter('signup-otp', 10), sendSignupOtp);
router.post('/signup', createAuthRateLimiter('signup', 20), signup);
router.post('/admin/signup/otp', createAuthRateLimiter('admin-signup-otp', 10), sendAdminSignupOtp);
router.post('/admin/signup', createAuthRateLimiter('admin-signup', 10), adminSignup);
router.post('/login', createAuthRateLimiter('login', 20), login);
router.post('/refresh', createAuthRateLimiter('refresh', 60), refresh);
router.post('/logout', createAuthRateLimiter('logout', 60), logout);
router.post('/password/reset/otp', createAuthRateLimiter('reset-otp', 10), requestPasswordResetOtp);
router.post('/password/reset', createAuthRateLimiter('reset-password', 10), resetPassword);
router.get('/me', requireGatewayUser, me);
router.get('/google/challenge', createAuthRateLimiter('google-challenge', 30), googleChallenge);
router.post('/google', createAuthRateLimiter('google-login', 20), googleLogin);

module.exports = router;
