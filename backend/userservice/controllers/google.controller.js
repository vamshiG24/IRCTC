const prisma = require('../config/prisma');
const { createSession } = require('../utils/tokens');
const { setAuthCookies } = require('../utils/authCookies');
const { withWelcomeEvent } = require('../events/welcomeOutbox');
const { issueGoogleChallenge, verifyGoogleCredential, consumeGoogleChallenge, clearGoogleChallenge } = require('../utils/googleAuth');
const { publicUserFields, cacheUserProfile } = require('../utils/userProfile');

function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function profileName(googleName, suppliedName, field) {
  const normalized = typeof googleName === 'string' ? googleName.trim() : '';
  const value = normalized && normalized.length <= 100 ? normalized : suppliedName;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
    throw requestError(`${field} is required and must contain 1–100 characters`, 422);
  }
  return value.trim();
}

async function googleChallenge(req, res, next) {
  try {
    return res.json(await issueGoogleChallenge(req, res));
  } catch (error) { return next(error); }
}

async function matchingEmailAccount(profile) {
  const user = await prisma.user.findUnique({
    where: { email: profile.email }, select: { ...publicUserFields, googleId: true },
  });
  if (user && !user.isEmailVerified) throw requestError('Verify your email before logging in', 403);
  if (user?.googleId && user.googleId !== profile.googleId) {
    throw requestError('A different Google account is already linked', 409);
  }
  return user;
}

async function attachGoogleIdentity(user, profile) {
  // Match only a verified account whose email and Google binding have not changed.
  await prisma.user.updateMany({
    where: { id: user.id, email: profile.email, isEmailVerified: true, googleId: null },
    data: { googleId: profile.googleId },
  });
  const linked = await prisma.user.findUnique({ where: { googleId: profile.googleId }, select: publicUserFields });
  if (!linked || linked.id !== user.id || !linked.isEmailVerified) {
    throw requestError('Account details changed. Start Google sign-in again', 409);
  }
  return linked;
}

async function googleLogin(req, res, next) {
  try {
    const challenge = await verifyGoogleCredential(req);
    const { profile } = challenge;
    let user = await prisma.user.findUnique({ where: { googleId: profile.googleId }, select: publicUserFields });
    let created = false;
    let newUser;
    let existingEmail;
    if (!user) {
      if (!profile.authoritativeEmail) {
        throw requestError('Use email/password sign-in for this email provider', 403);
      }
      existingEmail = await matchingEmailAccount(profile);
      if (!existingEmail) {
        newUser = {
          firstName: profileName(profile.firstName, req.body.firstName, 'firstName'),
          lastName: profileName(profile.lastName, req.body.lastName, 'lastName'),
          email: profile.email, googleId: profile.googleId,
          passwordHash: null, isEmailVerified: true,
        };
      }
    } else if (!user.isEmailVerified) {
      throw requestError('Verify your email before logging in', 403);
    }

    await consumeGoogleChallenge(challenge, res);
    if (!user) {
      try {
        if (existingEmail) {
          user = await attachGoogleIdentity(existingEmail, profile);
        } else {
          user = await prisma.user.create({ data: withWelcomeEvent(newUser), select: publicUserFields });
          created = true;
        }
      } catch (error) {
        if (error.code !== 'P2002') throw error;
        // Another signup or Google sign-in may have won the unique-index race.
        user = await prisma.user.findUnique({ where: { googleId: profile.googleId }, select: publicUserFields });
        if (!user) {
          const account = await matchingEmailAccount(profile);
          if (!account) throw requestError('Account details changed. Start Google sign-in again', 409);
          user = await attachGoogleIdentity(account, profile);
        }
        if (!user.isEmailVerified) throw requestError('Verify your email before logging in', 403);
      }
    }
    const tokens = await createSession(user.id);
    await cacheUserProfile(user);
    setAuthCookies(res, tokens);
    return res.status(created ? 201 : 200).json({ message: 'Google sign-in successful', user });
  } catch (error) {
    if (error.statusCode === 401) clearGoogleChallenge(res);
    if (error.code === 'P2002') return next(requestError('Google account is already linked to another user', 409));
    return next(error);
  }
}

module.exports = { googleChallenge, googleLogin };
