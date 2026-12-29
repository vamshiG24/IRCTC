const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { before, beforeEach, after, describe, it } = require('node:test');
const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const argon2 = require('argon2');

process.env.GOOGLE_CLIENT_ID = 'gis-integration-test.apps.googleusercontent.com';
process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');

const config = require('../config');
const googleClient = require('../config/google');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { corsOptions } = require('../config/cors');
const { googleChallenge, googleLogin } = require('../controllers/google.controller');
const authRoutes = require('../routes/auth.route');
const { login, refresh, logout, me } = require('../controllers/auth.controller');
const gatewayAuth = require('./helpers/gatewayAuth');
const trustedOrigin = require('../middleware/trustedOrigin');
const errorHandler = require('../middleware/errorHandler');

describe('Google Identity Services with real JWT verification', { timeout: 60000 }, () => {
  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const originalCertificates = googleClient.getFederatedSignonCertsAsync;
  const emails = new Set();
  const challengeIds = new Set();
  const sessionIds = new Set();
  const password = 'A long GIS test password 42!';
  let passwordHash;
  let server;
  let baseUrl;
  let certificateFailure = false;

  before(async () => {
    logger.silent = true;
    await connectRedis();
    await prisma.$connect();
    passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    // Only certificate retrieval is stubbed. Google's SDK still checks the RSA
    // signature, audience, issuer, and expiry using the local test key pair.
    googleClient.getFederatedSignonCertsAsync = async () => {
      if (certificateFailure) {
        throw Object.assign(new Error('Simulated certificate network outage'), {
          code: 'ETIMEDOUT',
        });
      }

      return {
        certs: { 'gis-test-key': keyPair.publicKey.export({ type: 'spki', format: 'pem' }) },
        format: 'PEM',
      };
    };

    const app = express();
    app.use(cors(corsOptions));
    app.use(express.json());
    app.use(cookieParser());
    app.use(trustedOrigin);
    app.get('/api/v1/auth/google/challenge', googleChallenge);
    app.post('/api/v1/auth/google', googleLogin);
    app.use('/api/v1/auth/routing', authRoutes);
    app.post('/api/v1/auth/login', login);
    app.post('/api/v1/auth/refresh', refresh);
    app.post('/api/v1/auth/logout', gatewayAuth({ config, redisClient, optional: true }), logout);
    app.get('/api/v1/auth/me', gatewayAuth({ config, redisClient }), me);
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    baseUrl = `http://localhost:${server.address().port}/api/v1/auth`;
  });

  beforeEach(() => {
    certificateFailure = false;
  });

  after(async () => {
    googleClient.getFederatedSignonCertsAsync = originalCertificates;
    if (server) await new Promise((resolve) => server.close(resolve));

    const users = await prisma.user.findMany({
      where: { email: { in: [...emails] } },
      select: { id: true },
    });

    if (emails.size) await prisma.user.deleteMany({ where: { email: { in: [...emails] } } });

    const keys = [
      ...[...challengeIds].map((id) => `userservice:google-challenge:${id}`),
      ...[...sessionIds].map((id) => `userservice:session:${id}`),
      ...users.map((user) => `userservice:profile:${user.id}`),
    ];

    if (redisClient.isReady && keys.length) await redisClient.del(keys);
    await prisma.$disconnect();
    if (redisClient.isOpen) redisClient.destroy();
  });

  function identity(extra = {}) {
    const profile = {
      sub: `test-google-${randomUUID()}`,
      email: `gis-test-${randomUUID()}@gmail.com`,
      email_verified: true,
      given_name: 'Google',
      family_name: 'Tester',
      ...extra,
    };

    emails.add(profile.email.toLowerCase());
    return profile;
  }

  async function request(path, { method = 'POST', body, cookies = {}, headers = {} } = {}) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: Object.entries(cookies)
          .map(([name, value]) => `${name}=${value}`)
          .join('; '),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });

    const rawCookies = response.headers.getSetCookie();
    const received = {};
    for (const line of rawCookies) {
      const pair = line.split(';')[0];
      const separator = pair.indexOf('=');
      const name = pair.slice(0, separator);
      const value = decodeURIComponent(pair.slice(separator + 1));
      received[name] = value;
      if (name === 'googleAuthChallenge' && /^[a-f0-9]{64}$/.test(value)) challengeIds.add(value);
      const claims = jwt.decode(value);
      if (claims?.sid) sessionIds.add(claims.sid);
    }

    return {
      status: response.status,
      body: await response.json(),
      cookies: received,
      rawCookies,
      headers: response.headers,
    };
  }

  async function challenge() {
    const response = await request('/google/challenge', { method: 'GET' });
    assert.equal(response.status, 200);
    return response;
  }

  function credential(profile, state, extra = {}, privateKey = keyPair.privateKey) {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        iss: 'https://accounts.google.com',
        aud: config.googleClientId,
        iat: now,
        exp: now + 3600,
        ...profile,
        nonce: state.body.nonce,
        ...extra,
      },
      privateKey,
      { algorithm: 'RS256', keyid: 'gis-test-key' },
    );
  }

  async function signIn(profile, state, extraBody = {}) {
    return request('/google', {
      cookies: state.cookies,
      body: { credential: credential(profile, state), ...extraBody },
    });
  }

  async function passwordAccount(profile, extra = {}) {
    return prisma.user.create({
      data: {
        email: profile.email,
        firstName: 'Existing',
        lastName: 'Account',
        passwordHash,
        isEmailVerified: true,
        ...extra,
      },
    });
  }

  async function passwordLogin(profile) {
    const response = await request('/login', { body: { email: profile.email, password } });
    assert.equal(response.status, 200);
    return response;
  }

  it('issues a browser-bound HTTP-only challenge with a five-minute lifetime', async () => {
    const state = await challenge();
    assert.equal(state.body.clientId, config.googleClientId);
    assert.equal(state.body.expiresIn, 300);
    assert.match(state.body.nonce, /^[a-f0-9]{64}$/);
    assert.match(state.rawCookies[0], /HttpOnly/);
    assert.match(state.rawCookies[0], /SameSite=Lax/);
    assert.match(state.rawCookies[0], /Path=\/api\/v1\/auth\/google/);
    assert.equal(state.headers.get('cache-control'), 'no-store');

    const ttl = await redisClient.ttl(
      `userservice:google-challenge:${state.cookies.googleAuthChallenge}`,
    );

    assert.ok(ttl > 0 && ttl <= 300);
  });

  it('creates a verified Google-only user and reuses cookie sessions, refresh, and logout', async () => {
    const profile = identity();
    const state = await challenge();

    const response = await signIn(profile, state, {
      googleId: 'forged-id',
      passwordHash: 'forged-hash',
      isEmailVerified: false,
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.user.email, profile.email);
    assert.equal(response.body.user.isEmailVerified, true);
    assert.equal('googleId' in response.body.user, false);
    assert.equal('passwordHash' in response.body.user, false);
    const stored = await prisma.user.findUnique({ where: { googleId: profile.sub } });
    assert.equal(stored.passwordHash, null);
    assert.equal(stored.firstName, profile.given_name);
    const events = await prisma.notificationOutbox.findMany({ where: { userId: stored.id } });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.type, 'user.welcome.requested');
    assert.ok(response.cookies.accessToken && response.cookies.refreshToken);
    assert.deepEqual(
      JSON.parse(await redisClient.get(`userservice:profile:${stored.id}`)),
      response.body.user,
    );
    const profileTtl = await redisClient.ttl(`userservice:profile:${stored.id}`);
    assert.ok(profileTtl > 43190 && profileTtl <= 43200);
    assert.equal((await request('/me', { method: 'GET', cookies: response.cookies })).status, 200);
    const rotated = await request('/refresh', { cookies: response.cookies });
    assert.equal(rotated.status, 200);
    assert.equal((await request('/logout', { cookies: rotated.cookies })).status, 200);
    assert.equal((await request('/me', { method: 'GET', cookies: rotated.cookies })).status, 401);
  });

  it('identifies returning users by sub even if their Google email changes', async () => {
    const profile = identity();
    const first = await signIn(profile, await challenge());
    const changed = identity({ sub: profile.sub });
    const second = await signIn(changed, await challenge());
    assert.equal(second.status, 200);
    assert.equal(second.body.user.id, first.body.user.id);
    assert.equal(second.body.user.email, first.body.user.email);
    assert.equal(await prisma.user.count({ where: { googleId: profile.sub } }), 1);
    assert.equal(
      await prisma.notificationOutbox.count({ where: { userId: first.body.user.id } }),
      1,
    );
  });

  it('rejects forged signatures, wrong audiences, wrong issuers, and expired ID tokens', async () => {
    const profile = identity();
    for (const variant of ['signature', 'audience', 'issuer', 'expiry']) {
      const state = await challenge();

      const overrides =
        variant === 'audience'
          ? { aud: 'another-client' }
          : variant === 'issuer'
            ? { iss: 'https://attacker.example' }
            : variant === 'expiry'
              ? {
                  iat: Math.floor(Date.now() / 1000) - 7200,
                  exp: Math.floor(Date.now() / 1000) - 3600,
                }
              : {};
      const token = credential(
        profile,
        state,
        overrides,
        variant === 'signature' ? otherKeyPair.privateKey : keyPair.privateKey,
      );
      const response = await request('/google', {
        cookies: state.cookies,
        body: { credential: token },
      });

      assert.equal(response.status, 401, variant);
      assert.equal(response.cookies.accessToken, undefined);
      assert.equal(JSON.stringify(response.body).includes(token), false);
    }

    assert.equal(await prisma.user.count({ where: { email: profile.email } }), 0);
  });

  it('requires the initiating browser cookie and matching nonce', async () => {
    const profile = identity();
    const state = await challenge();
    const token = credential(profile, state);
    assert.equal((await request('/google', { body: { credential: token } })).status, 401);
    const another = await challenge();
    assert.equal(
      (await request('/google', { cookies: another.cookies, body: { credential: token } })).status,
      401,
    );
  });

  it('consumes a successful challenge once and rejects replay or expired state', async () => {
    const profile = identity();
    const state = await challenge();
    assert.equal((await signIn(profile, state)).status, 201);
    assert.equal((await signIn(profile, state)).status, 401);
    const expired = await challenge();
    await redisClient.expire(
      `userservice:google-challenge:${expired.cookies.googleAuthChallenge}`,
      0,
    );
    assert.equal((await signIn(profile, expired)).status, 401);
  });

  it('accepts only one concurrent use of a challenge', async () => {
    const profile = identity();
    const state = await challenge();
    const responses = await Promise.all([signIn(profile, state), signIn(profile, state)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [201, 401]);
    assert.equal(await prisma.user.count({ where: { googleId: profile.sub } }), 1);
  });

  it('handles independent simultaneous sign-ins for the same Google identity', async () => {
    const profile = identity();
    const states = await Promise.all([challenge(), challenge()]);
    const responses = await Promise.all(states.map((state) => signIn(profile, state)));
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
    assert.equal(await prisma.user.count({ where: { googleId: profile.sub } }), 1);
  });

  it('matches a verified email/password account during Google sign-in and preserves its profile and password', async () => {
    const profile = identity();
    const existing = await passwordAccount(profile);

    const response = await signIn(
      {
        ...profile,
        email: profile.email.toUpperCase(),
        given_name: undefined,
        family_name: undefined,
      },
      await challenge(),
    );

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, existing.id);
    assert.equal(response.body.user.firstName, existing.firstName);
    assert.equal(response.body.user.lastName, existing.lastName);
    assert.equal('googleId' in response.body.user, false);
    assert.equal('passwordHash' in response.body.user, false);
    const stored = await prisma.user.findUnique({ where: { id: existing.id } });
    assert.equal(stored.googleId, profile.sub);
    assert.equal(stored.passwordHash, passwordHash);
    assert.equal(await prisma.notificationOutbox.count({ where: { userId: existing.id } }), 0);
    assert.equal(await prisma.user.count({ where: { email: profile.email } }), 1);
    assert.ok(response.cookies.accessToken && response.cookies.refreshToken);
    assert.equal(
      (await request('/me', { method: 'GET', cookies: response.cookies })).body.user.id,
      existing.id,
    );
    assert.equal((await passwordLogin(profile)).status, 200);
    assert.equal((await signIn(profile, await challenge())).body.user.id, existing.id);
  });

  it('matches a verified Workspace account during sign-in', async () => {
    const profile = identity({
      email: `gis-test-${randomUUID()}@workspace.example`,
      hd: 'workspace.example',
    });

    const existing = await passwordAccount(profile);
    const response = await signIn(profile, await challenge());
    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, existing.id);
    assert.equal(
      (await prisma.user.findUnique({ where: { id: existing.id } })).googleId,
      profile.sub,
    );
  });

  it('handles simultaneous Google sign-ins for an existing password account', async () => {
    const profile = identity();
    const existing = await passwordAccount(profile);
    const states = await Promise.all([challenge(), challenge()]);
    const responses = await Promise.all(states.map((state) => signIn(profile, state)));
    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200],
    );
    assert.ok(responses.every((response) => response.body.user.id === existing.id));
    const stored = await prisma.user.findUnique({ where: { id: existing.id } });
    assert.equal(stored.googleId, profile.sub);
    assert.equal(stored.passwordHash, passwordHash);
  });

  it('removes the separate linking routes', async () => {
    for (const [path, method] of [
      ['/google/link/challenge', 'GET'],
      ['/google/link', 'POST'],
    ]) {
      const response = await fetch(`${baseUrl}/routing${path}`, { method });
      assert.equal(response.status, 404);
      await response.text();
    }
  });

  it('never replaces a different Google identity already bound to the email', async () => {
    const profile = identity();
    const originalGoogleId = `test-google-${randomUUID()}`;
    const existing = await passwordAccount(profile, { googleId: originalGoogleId });
    const response = await signIn(profile, await challenge());
    assert.equal(response.status, 409);
    assert.equal(response.cookies.accessToken, undefined);
    assert.equal(
      (await prisma.user.findUnique({ where: { id: existing.id } })).googleId,
      originalGoogleId,
    );
  });

  it('allows only one Google identity to win simultaneous matching-email sign-ins', async () => {
    const first = identity();
    const second = identity({ email: first.email });
    const existing = await passwordAccount(first);
    const states = await Promise.all([challenge(), challenge()]);
    const responses = await Promise.all([signIn(first, states[0]), signIn(second, states[1])]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const stored = await prisma.user.findUnique({ where: { id: existing.id } });
    assert.ok([first.sub, second.sub].includes(stored.googleId));
    assert.equal(stored.passwordHash, passwordHash);
  });

  it('does not attach Google to an unverified local account', async () => {
    const profile = identity();
    const existing = await passwordAccount(profile, { isEmailVerified: false });
    const response = await signIn(profile, await challenge());
    assert.equal(response.status, 403);
    assert.equal(response.cookies.accessToken, undefined);
    const stored = await prisma.user.findUnique({ where: { id: existing.id } });
    assert.equal(stored.googleId, null);
    assert.equal(stored.isEmailVerified, false);
  });

  it('rejects unverified returning Google accounts', async () => {
    const profile = identity();
    await passwordAccount(profile, { googleId: profile.sub, isEmailVerified: false });
    const response = await signIn(profile, await challenge());
    assert.equal(response.status, 403);
    assert.equal(response.cookies.accessToken, undefined);
  });

  it('does not automatically match a non-Google-hosted email even when email_verified is true', async () => {
    const profile = identity({ email: `gis-test-${randomUUID()}@example.com` });
    const existing = await passwordAccount(profile);
    const response = await signIn(profile, await challenge());
    assert.equal(response.status, 403);
    assert.equal(response.cookies.accessToken, undefined);
    assert.equal((await prisma.user.findUnique({ where: { id: existing.id } })).googleId, null);
  });

  it('handles a password signup winning the unique email race', async () => {
    const profile = identity();
    const originalCreate = prisma.user.create;
    let existing;
    prisma.user.create = async (args) => {
      if (args.data.googleId === profile.sub) {
        existing = await originalCreate.call(prisma.user, {
          data: {
            email: profile.email,
            firstName: 'Concurrent',
            lastName: 'Signup',
            passwordHash,
            isEmailVerified: true,
          },
        });
      }

      return originalCreate.call(prisma.user, args);
    };

    let response;
    try {
      response = await signIn(profile, await challenge());
    } finally {
      prisma.user.create = originalCreate;
    }

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, existing.id);
    assert.equal(
      (await prisma.user.findUnique({ where: { id: existing.id } })).googleId,
      profile.sub,
    );
  });

  it('rejects the create race if the email was bound to another Google identity', async () => {
    const profile = identity();
    const originalCreate = prisma.user.create;
    const otherGoogleId = `test-google-${randomUUID()}`;
    prisma.user.create = async (args) => {
      if (args.data.googleId === profile.sub) {
        await originalCreate.call(prisma.user, {
          data: {
            email: profile.email,
            firstName: 'Concurrent',
            lastName: 'Signup',
            passwordHash,
            isEmailVerified: true,
            googleId: otherGoogleId,
          },
        });
      }

      return originalCreate.call(prisma.user, args);
    };

    let response;
    try {
      response = await signIn(profile, await challenge());
    } finally {
      prisma.user.create = originalCreate;
    }

    assert.equal(response.status, 409);
    assert.equal(response.cookies.accessToken, undefined);
    assert.equal(
      (await prisma.user.findUnique({ where: { email: profile.email } })).googleId,
      otherGoogleId,
    );
  });

  it('requires verified email and additional proof for non-Google-hosted new emails', async () => {
    const unverified = identity({ email_verified: false });
    assert.equal((await signIn(unverified, await challenge())).status, 401);
    const external = identity({ email: `gis-test-${randomUUID()}@example.com` });
    assert.equal((await signIn(external, await challenge())).status, 403);

    const workspace = identity({
      email: `gis-test-${randomUUID()}@workspace.example`,
      hd: 'workspace.example',
    });

    assert.equal((await signIn(workspace, await challenge())).status, 201);
  });

  it('collects missing names before consuming the challenge or creating the account', async () => {
    const profile = identity({ given_name: undefined, family_name: undefined });
    const state = await challenge();
    const response = await signIn(profile, state);
    assert.equal(response.status, 422);
    assert.equal(await prisma.user.count({ where: { email: profile.email } }), 0);

    const completed = await signIn(profile, state, {
      firstName: '  Local  ',
      lastName: '  Profile  ',
    });

    assert.equal(completed.status, 201);
    assert.equal(completed.body.user.firstName, 'Local');
    assert.equal(completed.body.user.lastName, 'Profile');
  });

  it('rejects cross-origin credential submissions', async () => {
    const profile = identity();
    const state = await challenge();

    const response = await request('/google', {
      cookies: state.cookies,
      headers: { Origin: 'https://untrusted.example' },
      body: { credential: credential(profile, state) },
    });

    assert.equal(response.status, 403);
    assert.equal(await prisma.user.count({ where: { email: profile.email } }), 0);
  });

  it('allows local names when a Google profile name exceeds the database limit', async () => {
    const profile = identity({ given_name: 'x'.repeat(101) });
    const response = await signIn(profile, await challenge(), { firstName: 'Short Name' });
    assert.equal(response.status, 201);
    assert.equal(response.body.user.firstName, 'Short Name');
  });

  it('validates input and configuration without accepting client identity fields', async () => {
    const state = await challenge();
    for (const body of [
      {},
      { credential: 123 },
      { credential: 'x'.repeat(16385) },
      { googleId: 'untrusted', email: 'untrusted@gmail.com' },
    ]) {
      assert.equal((await request('/google', { cookies: state.cookies, body })).status, 400);
    }

    const originalId = config.googleClientId;
    try {
      config.googleClientId = '';
      assert.equal((await request('/google/challenge', { method: 'GET' })).status, 503);
    } finally {
      config.googleClientId = originalId;
    }
  });

  it('returns a safe service error when verification certificates are unavailable', async () => {
    const profile = identity();
    const state = await challenge();
    certificateFailure = true;
    const response = await signIn(profile, state);
    assert.equal(response.status, 503);
    assert.equal(response.cookies.accessToken, undefined);
    assert.equal(response.body.error.message, 'Internal server error');
  });
});
