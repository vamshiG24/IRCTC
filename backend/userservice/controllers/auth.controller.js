const argon2 = require('argon2');
const { randomBytes } = require('node:crypto');
const prisma = require('../config/prisma');
const { sendOtp, verifyOtp, normalizeEmail } = require('../utils/email');

const {
  createSession,
  rotateSession,
  verifyRefreshToken,
  revokeSession,
} = require('../utils/tokens');

const { setAuthCookies, clearAuthCookies } = require('../utils/authCookies');
const { withWelcomeEvent } = require('../events/welcomeOutbox');

const {
  publicUserFields,
  cacheUserProfile,
  getUserProfile,
  invalidateUserProfile,
} = require('../utils/userProfile');

const validateAdminSignupInvite = require('../utils/adminSignupInvite');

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

// Step 1 of signup: emails a six-digit code to prove the address is real.
async function sendSignupOtp(req, res, next) {
  try {
    const email = normalizeEmail(requestBody(req).email);
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      throw requestError('An account with this email already exists', 409);
    }

    const { expiresIn } = await sendOtp(email);
    return res.status(202).json({ message: 'Verification email queued', expiresIn });
  } catch (error) {
    if (error.statusCode === 429 && error.retryAfter) {
      res.set('Retry-After', String(error.retryAfter));
    }

    return next(error);
  }
}

// Step 2 of signup: checks the code and creates the account. The welcome email is saved in the
// same transaction, so it is sent only if the account exists.
async function createAccount(req, res, next, role) {
  try {
    const body = requestBody(req);
    const firstName = validateName(body.firstName, 'firstName');
    const lastName = validateName(body.lastName, 'lastName');
    const email = normalizeEmail(body.email);
    const { password, otp } = body;

    // Password signup requires a password even though Google accounts may omit it.
    if (typeof password !== 'string' || password.length < 15 || password.length > 128) {
      throw requestError('Password must contain between 15 and 128 characters', 400);
    }

    if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
      throw requestError('A six-digit verification code is required', 400);
    }

    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      throw requestError('An account with this email already exists', 409);
    }

    if (!(await verifyOtp(email, otp))) {
      throw requestError('Verification code is invalid or expired', 400);
    }

    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

    const user = await prisma.user.create({
      data: withWelcomeEvent({
        firstName,
        lastName,
        email,
        passwordHash,
        isEmailVerified: true,
        role,
      }),
      select: publicUserFields,
    });

    return res.status(201).json({ message: 'Account created successfully', user });
  } catch (error) {
    // The database constraint also handles requests racing to register an email.
    if (error.code === 'P2002') {
      return next(requestError('An account with this email already exists', 409));
    }

    return next(error);
  }
}

let dummyPasswordHash;

// Creates a normal account.
function signup(req, res, next) {
  return createAccount(req, res, next, 'USER');
}

// Step 1 of admin signup. Needs an invite code.
function sendAdminSignupOtp(req, res, next) {
  try {
    validateAdminSignupInvite(requestBody(req).inviteCode);
  } catch (error) {
    return next(error);
  }

  return sendSignupOtp(req, res, next);
}

// Step 2 of admin signup.
function adminSignup(req, res, next) {
  try {
    // Recheck at account creation; requesting an OTP alone never grants admin access.
    validateAdminSignupInvite(requestBody(req).inviteCode);
  } catch (error) {
    return next(error);
  }

  return createAccount(req, res, next, 'ADMIN');
}

// Signs a user in. An unknown email still goes through a password check, so the response time does
// not reveal which emails have accounts.
async function login(req, res, next) {
  try {
    const body = requestBody(req);
    const email = normalizeEmail(body.email);
    const { password } = body;
    if (typeof password !== 'string' || !password || password.length > 128) {
      throw requestError('A password of at most 128 characters is required', 400);
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: { ...publicUserFields, passwordHash: true },
    });

    // Missing users and future Google-only accounts follow the same password check.
    if (!user?.passwordHash && !dummyPasswordHash) {
      dummyPasswordHash = argon2.hash(randomBytes(32).toString('hex'), { type: argon2.argon2id });
    }

    const hash = user?.passwordHash || (await dummyPasswordHash);
    const passwordMatches = await argon2.verify(hash, password);
    if (!user?.passwordHash || !passwordMatches) {
      throw requestError('Invalid email or password', 401);
    }

    if (!user.isEmailVerified) {
      throw requestError('Verify your email before logging in', 403);
    }

    const tokens = await createSession(user.id);
    await cacheUserProfile(user);
    setAuthCookies(res, tokens);
    const { passwordHash, ...publicUser } = user;
    return res.status(200).json({ message: 'Logged in successfully', user: publicUser });
  } catch (error) {
    return next(error);
  }
}

// Swaps the refresh token for new tokens. Each refresh token works once, so a stolen old one is
// useless.
async function refresh(req, res, next) {
  try {
    const token = req.cookies?.refreshToken;
    const claims = verifyRefreshToken(token);

    const user = await prisma.user.findUnique({
      where: { id: claims.sub },
      select: publicUserFields,
    });

    if (!user || !user.isEmailVerified) {
      await invalidateUserProfile(claims.sub);
      await revokeSession(claims.sid);
      throw requestError('Session is no longer valid. Please log in again', 401);
    }

    const tokens = await rotateSession(token);
    await cacheUserProfile(user);
    setAuthCookies(res, tokens);
    return res.status(200).json({ message: 'Tokens refreshed successfully' });
  } catch (error) {
    if (error.statusCode === 401) clearAuthCookies(res);
    return next(error);
  }
}

// Ends the session in Redis and clears the cookies. Works even when the access token has expired.
async function logout(req, res, next) {
  try {
    let claims;
    try {
      claims = verifyRefreshToken(req.cookies?.refreshToken);
    } catch (error) {
      if (error.statusCode !== 401) throw error;
    }

    const identity = claims
      ? { userId: claims.sub, sessionId: claims.sid }
      : req.gatewayVerified
        ? req.auth
        : undefined;

    if (identity) {
      await revokeSession(identity.sessionId);
      await invalidateUserProfile(identity.userId);
    }

    clearAuthCookies(res);
    return res.status(200).json({ message: 'Logged out successfully' });
  } catch (error) {
    return next(error);
  }
}

// Returns the signed-in user.
async function me(req, res, next) {
  try {
    const user = await getUserProfile(req.auth.userId);
    if (!user || !user.isEmailVerified) {
      await invalidateUserProfile(req.auth.userId);
      await revokeSession(req.auth.sessionId);
      clearAuthCookies(res);
      throw requestError('Session is no longer valid. Please log in again', 401);
    }

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ user });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  sendSignupOtp,
  signup,
  sendAdminSignupOtp,
  adminSignup,
  login,
  refresh,
  logout,
  me,
};
