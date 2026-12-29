const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');

// Isolated dependencies: no database, Redis, Kafka, or email provider is contacted.
function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

const config = require('../config');
const invite = 'test-only-admin-invitation-code-over-32-characters';
let users;
let sent;
let consumed;
let validOtp;
stub('../config/prisma', {
  user: {
    findUnique: async ({ where }) => users.find((user) => user.email === where.email) || null,
    create: async ({ data }) => {
      if (users.some((user) => user.email === data.email)) {
        throw Object.assign(new Error(), { code: 'P2002' });
      }

      const user = { id: String(users.length + 1), ...data };
      users.push(user);
      const { passwordHash, notificationEvents, ...publicUser } = user;
      return publicUser;
    },
  },
});
stub('../utils/email', {
  normalizeEmail: (email) => {
    if (typeof email !== 'string' || !email.includes('@')) {
      throw Object.assign(new Error('Invalid email'), { statusCode: 400 });
    }

    return email.trim().toLowerCase();
  },
  sendOtp: async (email) => {
    sent.push(email);
    return { expiresIn: 300 };
  },
  verifyOtp: async (email, otp) => {
    consumed.push({ email, otp });
    return validOtp && otp === '123456';
  },
});
stub('../utils/tokens', {});
stub('../utils/authCookies', {});
stub('../utils/userProfile', { publicUserFields: { id: true, role: true } });
stub('../events/welcomeOutbox', {
  withWelcomeEvent: (data) => ({
    ...data,
    notificationEvents: { create: { payload: { type: 'user.welcome.requested' } } },
  }),
});
const { signup, adminSignup, sendAdminSignupOtp } = require('../controllers/auth.controller');

beforeEach(() => {
  config.adminSignupInviteCode = invite;
  users = [];
  sent = [];
  consumed = [];
  validOtp = true;
});

const details = () => ({
  firstName: 'Railway',
  lastName: 'Admin',
  email: 'admin@example.test',
  password: 'A long admin test password!',
  otp: '123456',
  inviteCode: invite,
});

async function call(handler, body) {
  const result = {};

  const res = {
    status(code) {
      result.status = code;
      return this;
    },
    json(value) {
      result.body = value;
      return this;
    },
    set() {
      return this;
    },
  };

  await handler({ body }, res, (error) => {
    result.error = error;
    result.status = error.statusCode || 500;
  });
  return result;
}

test('admin signup and OTP issuance fail closed when the owner has not configured invites', async () => {
  for (const value of [undefined, '', 'too-short']) {
    config.adminSignupInviteCode = value;
    for (const handler of [sendAdminSignupOtp, adminSignup]) {
      const response = await call(handler, details());
      assert.equal(response.status, 503);
    }
  }

  assert.equal(users.length + sent.length + consumed.length, 0);
});
test('missing, wrong, oversized and non-string invites cannot send OTPs or create admins', async () => {
  for (const inviteCode of [
    undefined,
    'wrong',
    'x'.repeat(invite.length),
    'x'.repeat(257),
    123,
    ['bad'],
  ]) {
    for (const handler of [sendAdminSignupOtp, adminSignup]) {
      assert.equal((await call(handler, { ...details(), inviteCode })).status, 403);
    }
  }

  assert.equal(users.length + sent.length + consumed.length, 0);
});
test('valid admin invite queues email verification but does not create an account', async () => {
  const response = await call(sendAdminSignupOtp, details());
  assert.equal(response.status, 202);
  assert.deepEqual(sent, ['admin@example.test']);
  assert.equal(users.length, 0);
});
test('valid invite plus valid OTP creates ADMIN with a hashed password and welcome outbox record', async () => {
  const response = await call(adminSignup, { ...details(), role: 'USER' });
  assert.equal(response.status, 201);
  assert.equal(response.body.user.role, 'ADMIN');
  assert.equal(response.body.user.isEmailVerified, true);
  assert.equal(response.body.user.passwordHash, undefined);
  assert.equal(response.body.user.inviteCode, undefined);
  assert.equal(await require('argon2').verify(users[0].passwordHash, details().password), true);
  assert.ok(users[0].notificationEvents.create);
  assert.equal(users[0].inviteCode, undefined);
});
test('admin signup still requires OTP and rejects invalid or expired verification', async () => {
  assert.equal((await call(adminSignup, { ...details(), otp: undefined })).status, 400);
  validOtp = false;
  assert.equal((await call(adminSignup, details())).status, 400);
  assert.equal(users.length, 0);
});
test('normal signup always creates USER even when the request supplies ADMIN and a valid invite', async () => {
  const response = await call(signup, { ...details(), role: 'ADMIN', isEmailVerified: false });
  assert.equal(response.status, 201);
  assert.equal(response.body.user.role, 'USER');
});
test('admin signup cannot upgrade or replace an existing user', async () => {
  users.push({ id: 'existing', email: details().email, role: 'USER' });
  assert.equal((await call(adminSignup, details())).status, 409);
  assert.equal(users.length, 1);
  assert.equal(users[0].role, 'USER');
  assert.equal(consumed.length, 0);
});
test('gateway routes both admin registration endpoints through the authentication rate limiter', () => {
  const userRoutes = require('../../apigateway/routes/userRoutes');

  const proxied = [];
  const limited = [];

  const route = userRoutes({
    config: { nodeEnv: 'production' },
    authLimiter: (req, res, next) => {
      limited.push(req.path);
      next();
    },
    proxy: { middleware: (req) => proxied.push(req.path) },
  });

  for (const path of ['/api/v1/auth/admin/signup/otp', '/api/v1/auth/admin/signup']) {
    route({ method: 'POST', path }, {}, () => assert.fail('Admin signup route was not forwarded'));
  }

  assert.deepEqual(proxied, limited);
  assert.equal(limited.length, 2);
});
