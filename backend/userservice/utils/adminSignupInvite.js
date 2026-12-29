const { timingSafeEqual } = require('node:crypto');
const config = require('../config');

// Checks the invite code needed to create an admin account.
module.exports = function validateAdminSignupInvite(inviteCode) {
  const expected = config.adminSignupInviteCode;
  if (typeof expected !== 'string' || expected.length < 32 || expected.length > 256) {
    throw Object.assign(new Error('Admin signup is not configured. Contact the project owner'), {
      statusCode: 503,
    });
  }

  if (typeof inviteCode !== 'string' || inviteCode.length > 256) {
    throw Object.assign(new Error('A valid admin invite code is required'), { statusCode: 403 });
  }

  const actualBytes = Buffer.from(inviteCode);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    throw Object.assign(new Error('A valid admin invite code is required'), { statusCode: 403 });
  }
};
