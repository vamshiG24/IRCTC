const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { before, after, beforeEach, describe, it } = require('node:test');
const express = require('express');
const cookieParser = require('cookie-parser');
const argon2 = require('argon2');

process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.NOTIFICATION_ENCRYPTION_KEY = 'd'.repeat(64);
process.env.OTP_SECRET = 'test-only-user-mgmt-otp-secret-with-over-32-chars';

const config = require('../config');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const notifications = require('../events/notificationProducer');
const { decryptOtp } = require('../../shared/notifications');
const { login, me } = require('../controllers/auth.controller');

const {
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
} = require('../controllers/user.controller');
const {
  createGatewayContext,
  requireGatewayUser,
  requireGatewayAdmin,
} = require('../../shared/gatewayIdentity');

const { processAccountDeletions } = require('../events/accountDeletions');
const { createSession } = require('../utils/tokens');
const errorHandler = require('../middleware/errorHandler');

const GATEWAY_SECRET = randomBytes(48).toString('hex');

describe(
  'user management: update, password, sessions, reset, delete, admin',
  { timeout: 60000 },
  () => {
    const password = 'A strong initial password 123!';
    const newPassword = 'A brand new strong password 456!';
    const originalPublish = notifications.publishNotification;
    let passwordHash;
    let server;
    let baseUrl;
    let published = [];

    before(async () => {
      logger.silent = true;
      await connectRedis();
      await prisma.$connect();
      passwordHash = await argon2.hash(password, { type: argon2.argon2id });

      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use(createGatewayContext({ gatewaySharedSecret: GATEWAY_SECRET, requireGateway: true }));
      app.post('/api/v1/auth/login', login);
      app.post('/api/v1/auth/password/reset/otp', requestPasswordResetOtp);
      app.post('/api/v1/auth/password/reset', resetPassword);
      app.get('/api/v1/auth/me', requireGatewayUser, me);
      app.patch('/api/v1/users/me', requireGatewayUser, updateProfile);
      app.post('/api/v1/users/me/password', requireGatewayUser, changePassword);
      app.get('/api/v1/users/me/sessions', requireGatewayUser, listSessions);
      app.delete('/api/v1/users/me/sessions/:sessionId', requireGatewayUser, revokeOneSession);
      app.post('/api/v1/users/me/logout-all', requireGatewayUser, logoutAll);
      app.delete('/api/v1/users/me', requireGatewayUser, deleteAccount);
      app.get('/api/v1/users', requireGatewayUser, requireGatewayAdmin, listUsers);
      app.get('/api/v1/users/:id', requireGatewayUser, requireGatewayAdmin, getUserById);
      app.delete('/api/v1/users/:id', requireGatewayUser, requireGatewayAdmin, deleteUserById);
      app.use(errorHandler);

      server = app.listen(0);
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      baseUrl = `http://localhost:${server.address().port}`;
    });

    beforeEach(() => {
      published = [];
      notifications.publishNotification = async (event) => {
        published.push(event);
      };
    });

    after(async () => {
      notifications.publishNotification = originalPublish;
      if (server) await new Promise((resolve) => server.close(resolve));
      await prisma.$disconnect();
      if (redisClient.isOpen) redisClient.destroy();
    });

    async function req(path, { method = 'GET', body, auth, cookies = {} } = {}) {
      const headers = {
        'Content-Type': 'application/json',
        'X-Gateway-Key': GATEWAY_SECRET,
        ...(auth
          ? {
              'X-User-ID': auth.userId,
              'X-Session-ID': auth.sessionId,
              ...(auth.role ? { 'X-User-Role': auth.role } : {}),
            }
          : {}),
        ...(Object.keys(cookies).length
          ? {
              Cookie: Object.entries(cookies)
                .map(([k, v]) => `${k}=${v}`)
                .join('; '),
            }
          : {}),
      };
      const response = await fetch(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const text = await response.text();
      const json = text ? JSON.parse(text) : null;
      const setCookies = response.headers.getSetCookie?.() || [];
      const parsedCookies = {};
      for (const item of setCookies) {
        const [pair] = item.split(';');
        const idx = pair.indexOf('=');
        parsedCookies[pair.slice(0, idx)] = pair.slice(idx + 1);
      }

      return { status: response.status, body: json, cookies: parsedCookies };
    }

    async function createUser(t, extra = {}) {
      const email = `mgmt-${randomUUID()}@example.com`;

      const user = await prisma.user.create({
        data: {
          firstName: 'Initial',
          lastName: 'User',
          email,
          passwordHash,
          isEmailVerified: true,
          role: 'USER',
          ...extra,
        },
      });

      t.after(async () => {
        await prisma.user.deleteMany({ where: { id: user.id } });
        await prisma.pendingAccountDeletion.deleteMany({ where: { userId: user.id } });
        await redisClient.del(`userservice:profile:${user.id}`);
        const sids = await redisClient.sMembers(`userservice:user-sessions:${user.id}`);
        if (sids.length) await redisClient.del(sids.map((id) => `userservice:session:${id}`));
        await redisClient.del(`userservice:user-sessions:${user.id}`);
        const hash = createHash('sha256').update(email).digest('hex');
        await redisClient.del([
          `userservice:reset-otp:{${hash}}:code`,
          `userservice:reset-otp:{${hash}}:cooldown`,
          `userservice:signup-otp:{${hash}}:code`,
          `userservice:signup-otp:{${hash}}:cooldown`,
        ]);
      });
      return user;
    }

    async function makeAuth(user) {
      const tokens = await createSession(user.id);

      const payload = JSON.parse(
        Buffer.from(tokens.accessToken.split('.')[1], 'base64url').toString('utf8'),
      );

      return { userId: user.id, sessionId: payload.sid, role: user.role, tokens };
    }

    it('updates firstName and lastName, refreshes Redis cache, and rejects disallowed fields', async (t) => {
      const user = await createUser(t);
      const auth = await makeAuth(user);

      const badRole = await req('/api/v1/users/me', {
        method: 'PATCH',
        auth,
        body: { firstName: 'Hack', role: 'ADMIN' },
      });

      assert.equal(badRole.status, 400);

      const badEmpty = await req('/api/v1/users/me', { method: 'PATCH', auth, body: {} });
      assert.equal(badEmpty.status, 400);

      const updated = await req('/api/v1/users/me', {
        method: 'PATCH',
        auth,
        body: { firstName: '  Vamshi  ', lastName: 'Rail' },
      });

      assert.equal(updated.status, 200);
      assert.equal(updated.body.user.firstName, 'Vamshi');
      assert.equal(updated.body.user.lastName, 'Rail');
      assert.equal('passwordHash' in updated.body.user, false);

      const cached = JSON.parse(await redisClient.get(`userservice:profile:${user.id}`));
      assert.equal(cached.firstName, 'Vamshi');
      assert.equal(cached.lastName, 'Rail');

      const meRes = await req('/api/v1/auth/me', { auth });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.user.firstName, 'Vamshi');
    });

    it('changes password, rotates current session, and revokes all other sessions', async (t) => {
      const user = await createUser(t);
      const auth1 = await makeAuth(user);
      const auth2 = await makeAuth(user);

      const wrong = await req('/api/v1/users/me/password', {
        method: 'POST',
        auth: auth1,
        body: { currentPassword: 'wrong-password-1234', newPassword },
      });

      assert.equal(wrong.status, 401);

      const changed = await req('/api/v1/users/me/password', {
        method: 'POST',
        auth: auth1,
        body: { currentPassword: password, newPassword },
      });

      assert.equal(changed.status, 200);
      assert.ok(changed.cookies.accessToken && changed.cookies.refreshToken);

      assert.equal(await redisClient.exists(`userservice:session:${auth1.sessionId}`), 0);
      assert.equal(await redisClient.exists(`userservice:session:${auth2.sessionId}`), 0);

      const oldLogin = await req('/api/v1/auth/login', {
        method: 'POST',
        body: { email: user.email, password },
      });

      assert.equal(oldLogin.status, 401);

      const newLogin = await req('/api/v1/auth/login', {
        method: 'POST',
        body: { email: user.email, password: newPassword },
      });

      assert.equal(newLogin.status, 200);
    });

    it('rejects password change for Google-only accounts', async (t) => {
      const user = await createUser(t, { passwordHash: null, googleId: `google-${randomUUID()}` });
      const auth = await makeAuth(user);

      const res = await req('/api/v1/users/me/password', {
        method: 'POST',
        auth,
        body: { currentPassword: password, newPassword },
      });

      assert.equal(res.status, 400);
    });

    it('lists active sessions, revokes one own session, and logs out from all devices', async (t) => {
      const user = await createUser(t);
      const other = await createUser(t);
      const auth1 = await makeAuth(user);
      const auth2 = await makeAuth(user);
      const otherAuth = await makeAuth(other);

      const list = await req('/api/v1/users/me/sessions', { auth: auth1 });
      assert.equal(list.status, 200);
      assert.equal(list.body.sessions.length, 2);
      assert.equal(list.body.sessions.find((s) => s.id === auth1.sessionId).isCurrent, true);
      assert.equal(JSON.stringify(list.body).includes('refreshHash'), false);

      // Cannot revoke another user's session.
      const crossRevoke = await req(`/api/v1/users/me/sessions/${otherAuth.sessionId}`, {
        method: 'DELETE',
        auth: auth1,
      });

      assert.equal(crossRevoke.status, 404);
      assert.equal(await redisClient.exists(`userservice:session:${otherAuth.sessionId}`), 1);

      // Revoke own second session.
      const ownRevoke = await req(`/api/v1/users/me/sessions/${auth2.sessionId}`, {
        method: 'DELETE',
        auth: auth1,
      });

      assert.equal(ownRevoke.status, 200);
      assert.equal(await redisClient.exists(`userservice:session:${auth2.sessionId}`), 0);

      // Logout all remaining.
      const logoutAllRes = await req('/api/v1/users/me/logout-all', {
        method: 'POST',
        auth: auth1,
      });

      assert.equal(logoutAllRes.status, 200);
      assert.equal(logoutAllRes.body.revokedSessions, 1);
      assert.equal(await redisClient.exists(`userservice:session:${auth1.sessionId}`), 0);
      assert.equal(await redisClient.exists(`userservice:profile:${user.id}`), 0);
    });

    it('deletes a password account with re-auth and cascades session/cache cleanup', async (t) => {
      const user = await createUser(t);
      const auth = await makeAuth(user);

      const noPwd = await req('/api/v1/users/me', { method: 'DELETE', auth, body: {} });
      assert.equal(noPwd.status, 400);

      const badPwd = await req('/api/v1/users/me', {
        method: 'DELETE',
        auth,
        body: { password: 'wrong-password-here' },
      });

      assert.equal(badPwd.status, 401);
      assert.equal(await prisma.user.count({ where: { id: user.id } }), 1);

      const del = await req('/api/v1/users/me', { method: 'DELETE', auth, body: { password } });
      assert.equal(del.status, 200);
      assert.equal(await prisma.user.count({ where: { id: user.id } }), 0);
      assert.equal(await redisClient.exists(`userservice:session:${auth.sessionId}`), 0);
      assert.equal(await redisClient.exists(`userservice:profile:${user.id}`), 0);

      // The booking cancellation survives an outage and is removed only once acknowledged.
      const calls = [];

      const pending = () =>
        prisma.pendingAccountDeletion.findUnique({ where: { userId: user.id } });

      await processAccountDeletions({
        userIds: [user.id],
        fetcher: async () => {
          throw new Error('Booking down');
        },
      });
      assert.equal((await pending()).attempts, 1);
      await prisma.pendingAccountDeletion.update({
        where: { userId: user.id },
        data: { nextAttemptAt: new Date(0) },
      });
      await processAccountDeletions({
        userIds: [user.id],
        fetcher: async (url, options) => {
          calls.push({ url, options });
          return { ok: true };
        },
      });
      assert.equal(await pending(), null);
      assert.equal(
        calls[0].url,
        `${config.bookingServiceUrl}/internal/users/${user.id}/cancel-bookings`,
      );
      assert.equal(calls[0].options.method, 'POST');
    });

    it('gives known and unknown emails the same reset replies, even when Kafka is down', async (t) => {
      const user = await createUser(t);
      const missing = `missing-${randomUUID()}@example.com`;
      t.after(() => {
        const prefix = `userservice:reset-otp:{${createHash('sha256').update(missing).digest('hex')}}`;
        return redisClient.del([`${prefix}:code`, `${prefix}:cooldown`]);
      });
      notifications.publishNotification = async () => {
        throw new Error('Kafka down');
      };

      const ask = (email) =>
        req('/api/v1/auth/password/reset/otp', { method: 'POST', body: { email } });

      for (const status of [202, 429]) {
        const known = await ask(user.email);
        const unknown = await ask(missing);
        assert.equal(known.status, status);
        assert.deepEqual(unknown, known);
      }
    });

    it('deletes a Google-only account only when confirmText is DELETE', async (t) => {
      const user = await createUser(t, { passwordHash: null, googleId: `google-${randomUUID()}` });
      const auth = await makeAuth(user);

      const rejected = await req('/api/v1/users/me', {
        method: 'DELETE',
        auth,
        body: { confirmText: 'yes' },
      });

      assert.equal(rejected.status, 400);
      assert.equal(await prisma.user.count({ where: { id: user.id } }), 1);

      const del = await req('/api/v1/users/me', {
        method: 'DELETE',
        auth,
        body: { confirmText: 'DELETE' },
      });

      assert.equal(del.status, 200);
      assert.equal(await prisma.user.count({ where: { id: user.id } }), 0);
    });

    it('resets password via isolated reset OTP namespace and revokes active sessions', async (t) => {
      const user = await createUser(t);
      const auth = await makeAuth(user);

      // Unknown email still gets generic 202 and sends no event.
      const missing = `missing-${randomUUID()}@example.com`;
      t.after(() => {
        const prefix = `userservice:reset-otp:{${createHash('sha256').update(missing).digest('hex')}}`;
        return redisClient.del([`${prefix}:code`, `${prefix}:cooldown`]);
      });

      const unknown = await req('/api/v1/auth/password/reset/otp', {
        method: 'POST',
        body: { email: missing },
      });

      assert.equal(unknown.status, 202);
      assert.equal(published.length, 0);

      // Known verified user queues reset OTP.
      const otpRes = await req('/api/v1/auth/password/reset/otp', {
        method: 'POST',
        body: { email: user.email },
      });

      assert.equal(otpRes.status, 202);
      assert.equal(published.length, 1);
      const event = published[0];
      assert.equal(event.data.purpose, 'reset');
      const otp = decryptOtp(event.data.otp, config.notificationEncryptionKey, event.id);

      const reset = await req('/api/v1/auth/password/reset', {
        method: 'POST',
        body: { email: user.email, otp, newPassword },
      });

      assert.equal(reset.status, 200);
      assert.equal(await redisClient.exists(`userservice:session:${auth.sessionId}`), 0);

      const newLogin = await req('/api/v1/auth/login', {
        method: 'POST',
        body: { email: user.email, password: newPassword },
      });

      assert.equal(newLogin.status, 200);
    });

    it('enforces admin-only user list, get, and delete (blocking self-delete)', async (t) => {
      const admin = await createUser(t, { role: 'ADMIN', firstName: 'Admin' });
      const member = await createUser(t, { role: 'USER', firstName: 'MemberUnique' });
      const adminAuth = await makeAuth(admin);
      const memberAuth = await makeAuth(member);

      assert.equal((await req('/api/v1/users', { auth: memberAuth })).status, 403);
      assert.equal((await req(`/api/v1/users/${member.id}`, { auth: memberAuth })).status, 403);
      assert.equal(
        (await req(`/api/v1/users/${member.id}`, { method: 'DELETE', auth: memberAuth })).status,
        403,
      );

      const list = await req(`/api/v1/users?q=${encodeURIComponent(member.email)}`, {
        auth: adminAuth,
      });

      assert.equal(list.status, 200);
      assert.equal(list.body.data.length, 1);
      assert.equal(list.body.data[0].id, member.id);
      assert.equal('passwordHash' in list.body.data[0], false);

      const single = await req(`/api/v1/users/${member.id}`, { auth: adminAuth });
      assert.equal(single.status, 200);
      assert.equal(single.body.user.email, member.email);

      const selfDel = await req(`/api/v1/users/${admin.id}`, { method: 'DELETE', auth: adminAuth });
      assert.equal(selfDel.status, 400);

      const adminDel = await req(`/api/v1/users/${member.id}`, {
        method: 'DELETE',
        auth: adminAuth,
      });

      assert.equal(adminDel.status, 200);
      assert.equal(await prisma.user.count({ where: { id: member.id } }), 0);
      assert.equal(await prisma.pendingAccountDeletion.count({ where: { userId: member.id } }), 1);
      assert.equal(await redisClient.exists(`userservice:session:${memberAuth.sessionId}`), 0);
    });
  },
);
