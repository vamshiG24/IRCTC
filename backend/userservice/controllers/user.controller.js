const argon2 = require('argon2');
const { randomBytes } = require('node:crypto');
const prisma = require('../config/prisma');
const { redisClient, connectRedis } = require('../config/redis');
const { deleteUserAndQueueCancellation } = require('../events/accountDeletions');
const { sendOtp, verifyOtp, normalizeEmail } = require('../utils/email');

const {
  createSession,
  revokeSession,
  revokeAllUserSessions,
  listUserSessions,
} = require('../utils/tokens');

const { setAuthCookies, clearAuthCookies } = require('../utils/authCookies');

const {
  publicUserFields,
  cacheUserProfile,
  invalidateUserProfile,
} = require('../utils/userProfile');

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ALLOWED_PROFILE_FIELDS = new Set(['firstName', 'lastName']);
let dummyPasswordHash;

// Creates an error with an HTTP status, which the error handler sends to the client.
function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// Returns the JSON body, or reports that it is missing.
function requestBody(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw requestError('A JSON request body is required', 400);
  }

  return req.body;
}

// Checks and trims a first or last name.
function validateName(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
    throw requestError(`${field} must contain between 1 and 100 characters`, 400);
  }

  return value.trim();
}

// Checks the length of a new password. Long passwords are safer than complicated rules.
function validateNewPassword(password, field = 'New password') {
  if (typeof password !== 'string' || password.length < 15 || password.length > 128) {
    throw requestError(`${field} must contain between 15 and 128 characters`, 400);
  }

  return password;
}

// Checks a password. Without a stored password it checks a dummy one, so both cases take the same
// time.
async function verifyPasswordOrDummy(hash, candidate) {
  if (!hash && !dummyPasswordHash) {
    dummyPasswordHash = argon2.hash(randomBytes(32).toString('hex'), { type: argon2.argon2id });
  }

  const targetHash = hash || (await dummyPasswordHash);
  const matches = await argon2.verify(targetHash, candidate);
  return Boolean(hash && matches);
}

// Changes the name. Other fields, such as role or email, are rejected.
async function updateProfile(req, res, next) {
  try {
    const body = requestBody(req);
    const keys = Object.keys(body);
    if (keys.length === 0) {
      throw requestError('Provide firstName or lastName to update', 400);
    }

    const disallowed = keys.filter((key) => !ALLOWED_PROFILE_FIELDS.has(key));
    if (disallowed.length > 0) {
      throw requestError(`Fields cannot be updated here: ${disallowed.join(', ')}`, 400);
    }

    const data = {};
    if (Object.hasOwn(body, 'firstName')) {
      data.firstName = validateName(body.firstName, 'firstName');
    }

    if (Object.hasOwn(body, 'lastName')) data.lastName = validateName(body.lastName, 'lastName');

    const user = await prisma.user.update({
      where: { id: req.auth.userId },
      data,
      select: publicUserFields,
    });

    if (user.isEmailVerified) {
      await cacheUserProfile(user);
    } else {
      await invalidateUserProfile(user.id);
    }

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ message: 'Profile updated successfully', user });
  } catch (error) {
    if (error.code === 'P2025') {
      await invalidateUserProfile(req.auth.userId);
      await revokeSession(req.auth.sessionId, req.auth.userId);
      clearAuthCookies(res);
      return next(requestError('Account not found', 404));
    }

    return next(error);
  }
}

// Changes the password after checking the current one.
async function changePassword(req, res, next) {
  try {
    const body = requestBody(req);
    const { currentPassword, newPassword } = body;
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 128) {
      throw requestError('Current password is required', 400);
    }

    validateNewPassword(newPassword);
    if (newPassword === currentPassword) {
      throw requestError('New password must be different from your current password', 400);
    }

    const user = await prisma.user.findUnique({
      where: { id: req.auth.userId },
      select: { ...publicUserFields, passwordHash: true },
    });

    if (!user || !user.isEmailVerified) {
      await invalidateUserProfile(req.auth.userId);
      await revokeSession(req.auth.sessionId, req.auth.userId);
      clearAuthCookies(res);
      throw requestError('Session is no longer valid. Please log in again', 401);
    }

    if (!user.passwordHash) {
      throw requestError('This account signs in with Google and has no password to change', 400);
    }

    const matches = await verifyPasswordOrDummy(user.passwordHash, currentPassword);
    if (!matches) {
      throw requestError('Current password is incorrect', 401);
    }

    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
      select: publicUserFields,
    });

    // Revoke every existing session (including the old current one) and issue a fresh session.
    await revokeAllUserSessions(user.id);
    const tokens = await createSession(user.id);
    await cacheUserProfile(updated);
    setAuthCookies(res, tokens);

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ message: 'Password updated successfully' });
  } catch (error) {
    return next(error);
  }
}

// Lists the devices on which the user is signed in.
async function listSessions(req, res, next) {
  try {
    const sessions = await listUserSessions(req.auth.userId, req.auth.sessionId);
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ sessions });
  } catch (error) {
    return next(error);
  }
}

// Signs out one device. Users can only end their own sessions.
async function revokeOneSession(req, res, next) {
  try {
    const { sessionId } = req.params;
    if (!UUID_REGEX.test(sessionId)) {
      throw requestError('Invalid session ID', 400);
    }

    await connectRedis();
    const stored = await redisClient.get(`userservice:session:${sessionId}`);
    if (!stored) {
      throw requestError('Session not found', 404);
    }

    let session;
    try {
      session = JSON.parse(stored);
    } catch {
      session = null;
    }

    if (!session || session.userId !== req.auth.userId) {
      throw requestError('Session not found', 404);
    }

    await revokeSession(sessionId, req.auth.userId);
    if (sessionId === req.auth.sessionId) {
      clearAuthCookies(res);
    }

    return res.status(200).json({ message: 'Session revoked successfully' });
  } catch (error) {
    return next(error);
  }
}

// Signs out every device.
async function logoutAll(req, res, next) {
  try {
    const revokedSessions = await revokeAllUserSessions(req.auth.userId);
    await invalidateUserProfile(req.auth.userId);
    clearAuthCookies(res);
    return res.status(200).json({
      message: 'Logged out from all devices successfully',
      revokedSessions,
    });
  } catch (error) {
    return next(error);
  }
}

// Deletes the user's own account after they confirm it. Their upcoming bookings are cancelled in
// the background.
async function deleteAccount(req, res, next) {
  try {
    const body = requestBody(req);

    const user = await prisma.user.findUnique({
      where: { id: req.auth.userId },
      select: { id: true, passwordHash: true },
    });

    if (!user) {
      await revokeAllUserSessions(req.auth.userId);
      await invalidateUserProfile(req.auth.userId);
      clearAuthCookies(res);
      throw requestError('Account not found', 404);
    }

    if (user.passwordHash) {
      if (typeof body.password !== 'string' || !body.password || body.password.length > 128) {
        throw requestError('Password is required to delete your account', 400);
      }

      const matches = await verifyPasswordOrDummy(user.passwordHash, body.password);
      if (!matches) {
        throw requestError('Password is incorrect', 401);
      }
    } else {
      const confirm = typeof body.confirmText === 'string' ? body.confirmText.trim() : '';
      if (confirm !== 'DELETE') {
        throw requestError('Type DELETE in confirmText to delete your account', 400);
      }
    }

    await deleteUserAndQueueCancellation(user.id);
    await revokeAllUserSessions(user.id);
    await invalidateUserProfile(user.id);
    clearAuthCookies(res);

    return res.status(200).json({ message: 'Account deleted successfully' });
  } catch (error) {
    if (error.code === 'P2025') {
      await revokeAllUserSessions(req.auth.userId);
      await invalidateUserProfile(req.auth.userId);
      clearAuthCookies(res);
      return next(requestError('Account not found', 404));
    }

    return next(error);
  }
}

// Step 1 of a password reset: sends a code by email.
async function requestPasswordResetOtp(req, res, next) {
  try {
    const email = normalizeEmail(requestBody(req).email);

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, isEmailVerified: true, passwordHash: true },
    });

    // Every email gets the same cooldown, errors and response. Only a real password
    // account is sent a code, so the reply does not reveal whether one exists.
    await sendOtp(email, {
      purpose: 'reset',
      deliver: Boolean(user?.isEmailVerified && user.passwordHash),
    });
    return res.status(202).json({
      message: 'If an account with that email exists, a reset code has been queued',
      expiresIn: 300,
    });
  } catch (error) {
    if (error.statusCode === 429 && error.retryAfter) {
      res.set('Retry-After', String(error.retryAfter));
    }

    return next(error);
  }
}

// Step 2 of a password reset: checks the code and saves the new password.
async function resetPassword(req, res, next) {
  try {
    const body = requestBody(req);
    const email = normalizeEmail(body.email);
    const { otp, newPassword } = body;
    if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
      throw requestError('A six-digit verification code is required', 400);
    }

    validateNewPassword(newPassword);

    if (!(await verifyOtp(email, otp, { purpose: 'reset' }))) {
      throw requestError('Verification code is invalid or expired', 400);
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, isEmailVerified: true, passwordHash: true },
    });

    if (!user || !user.isEmailVerified || !user.passwordHash) {
      throw requestError('Verification code is invalid or expired', 400);
    }

    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
    });

    await revokeAllUserSessions(user.id);
    await invalidateUserProfile(user.id);
    clearAuthCookies(res);

    return res.status(200).json({
      message: 'Password reset successfully. Please log in with your new password',
    });
  } catch (error) {
    return next(error);
  }
}

// Lists users for admins, with search, a role filter and pages.
async function listUsers(req, res, next) {
  try {
    const rawPage = req.query.page === undefined ? 1 : Number(req.query.page);
    const rawLimit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const page = Number.isInteger(rawPage) && rawPage >= 1 && rawPage <= 1000 ? rawPage : 1;
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 20;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const roleFilter = req.query.role;

    const where = {};
    if (roleFilter !== undefined && roleFilter !== '') {
      if (!['USER', 'ADMIN'].includes(roleFilter)) {
        throw requestError('Role filter must be USER or ADMIN', 400);
      }

      where.role = roleFilter;
    }

    if (q) {
      where.OR = [
        { email: { contains: q, mode: 'insensitive' } },
        { firstName: { contains: q, mode: 'insensitive' } },
        { lastName: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: publicUserFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      data: users,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    return next(error);
  }
}

// Returns one user for admins.
async function getUserById(req, res, next) {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      throw requestError('Invalid user ID', 400);
    }

    const user = await prisma.user.findUnique({ where: { id }, select: publicUserFields });
    if (!user) {
      throw requestError('User not found', 404);
    }

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ user });
  } catch (error) {
    return next(error);
  }
}

// Lets an admin delete another user. Admins cannot delete themselves here.
async function deleteUserById(req, res, next) {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      throw requestError('Invalid user ID', 400);
    }

    if (id === req.auth.userId) {
      throw requestError('Use DELETE /api/v1/users/me to delete your own account', 400);
    }

    await deleteUserAndQueueCancellation(id);
    await revokeAllUserSessions(id);
    await invalidateUserProfile(id);

    return res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    if (error.code === 'P2025') {
      return next(requestError('User not found', 404));
    }

    return next(error);
  }
}

module.exports = {
  updateProfile,
  changePassword,
  listSessions,
  revokeOneSession,
  logoutAll,
  deleteAccount,
  requestPasswordResetOtp,
  resetPassword,
  listUsers,
  getUserById,
  deleteUserById,
};
