const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { before, after, describe, it } = require('node:test');
const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const argon2 = require('argon2');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = randomBytes(48).toString('hex');
process.env.REFRESH_TOKEN_SECRET = randomBytes(48).toString('hex');

const config = require('../config');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { redisClient, connectRedis } = require('../config/redis');
const { corsOptions } = require('../config/cors');
const { login, refresh, logout, me } = require('../controllers/auth.controller');
const gatewayAuth = require('./helpers/gatewayAuth');
const trustedOrigin = require('../middleware/trustedOrigin');
const errorHandler = require('../middleware/errorHandler');

describe('cookie login and refresh sessions', { timeout: 60000 }, () => {
  const password = 'A long test password 42!';
  const issuedSessionIds = new Set();
  let passwordHash;
  let server;
  let baseUrl;

  before(async () => {
    logger.silent = true;
    await connectRedis();
    await prisma.$connect();
    passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const app = express();
    app.use(cors(corsOptions));
    app.use(express.json());
    app.use(cookieParser());
    app.use(trustedOrigin);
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
    baseUrl = `http://localhost:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (redisClient.isReady && issuedSessionIds.size) {
      await redisClient.del([...issuedSessionIds].map((id) => `userservice:session:${id}`));
    }

    await prisma.$disconnect();
    if (redisClient.isOpen) redisClient.destroy();
  });

  async function account(t, extra = {}) {
    const email = `login-test-${randomUUID()}@example.com`;

    const user = await prisma.user.create({
      data: {
        firstName: 'Login',
        lastName: 'Test',
        email,
        passwordHash,
        isEmailVerified: true,
        ...extra,
      },
    });

    t.after(async () => {
      await prisma.user.deleteMany({ where: { id: user.id } });
      await redisClient.del(`userservice:profile:${user.id}`);
    });
    return user;
  }

  async function request(path, { method = 'POST', body, cookies = {}, headers = {} } = {}) {
    const response = await fetch(baseUrl + '/api/v1/auth' + path, {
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
    const receivedCookies = {};
    for (const line of rawCookies) {
      const pair = line.split(';')[0];
      const separator = pair.indexOf('=');
      const name = pair.slice(0, separator);
      const value = decodeURIComponent(pair.slice(separator + 1));
      receivedCookies[name] = value;
      const claims = jwt.decode(value);
      if (claims?.sid) issuedSessionIds.add(claims.sid);
    }

    return {
      status: response.status,
      body: await response.json(),
      headers: response.headers,
      rawCookies,
      cookies: receivedCookies,
    };
  }

  function signedAccess(token, changes, options = {}) {
    const claims = { ...jwt.decode(token), ...changes };
    return jwt.sign(claims, config.accessTokenSecret, { algorithm: 'HS256', ...options });
  }

  async function signIn(user) {
    const response = await request('/login', { body: { email: user.email, password } });
    assert.equal(response.status, 200);
    return response;
  }

  it('sets HTTP-only cookies and stores only a refresh-token hash in Redis', async (t) => {
    const user = await account(t);

    const response = await request('/login', {
      body: { email: `  ${user.email.toUpperCase()}  `, password },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, user.id);
    assert.equal('passwordHash' in response.body.user, false);
    assert.equal('accessToken' in response.body, false);
    assert.equal('refreshToken' in response.body, false);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.rawCookies.length, 2);
    for (const line of response.rawCookies) {
      assert.match(line, /HttpOnly/);
      assert.match(line, /SameSite=Lax/);
    }

    assert.match(
      response.rawCookies.find((line) => line.startsWith('accessToken=')),
      /Path=\/(?:;|$)/,
    );
    assert.match(
      response.rawCookies.find((line) => line.startsWith('refreshToken=')),
      /Path=\/api\/v1\/auth(?:;|$)/,
    );
    const access = jwt.decode(response.cookies.accessToken);
    const refreshClaims = jwt.decode(response.cookies.refreshToken);
    assert.equal(access.exp - access.iat, 900);
    assert.equal(refreshClaims.exp - refreshClaims.iat, 604800);
    assert.equal(access.sub, user.id);
    assert.equal(access.sid, refreshClaims.sid);
    const stored = JSON.parse(await redisClient.get(`userservice:session:${access.sid}`));
    assert.equal(stored.userId, user.id);
    assert.equal(
      stored.refreshHash,
      createHash('sha256').update(response.cookies.refreshToken).digest('hex'),
    );
    assert.equal(JSON.stringify(stored).includes(response.cookies.refreshToken), false);
    const ttl = await redisClient.ttl(`userservice:session:${access.sid}`);
    assert.ok(ttl > 0 && ttl <= 604800);
    const profile = JSON.parse(await redisClient.get(`userservice:profile:${user.id}`));
    assert.deepEqual(profile, response.body.user);
    assert.equal('passwordHash' in profile, false);
    assert.equal('refreshHash' in profile, false);
    const profileTtl = await redisClient.ttl(`userservice:profile:${user.id}`);
    assert.ok(profileTtl > 43190 && profileTtl <= 43200);
  });

  it('returns the same generic error for wrong passwords, missing users, and Google-only accounts', async (t) => {
    const user = await account(t);
    const googleOnly = await account(t, { passwordHash: null });
    for (const credentials of [
      { email: user.email, password: 'wrong password' },
      { email: `missing-${randomUUID()}@example.com`, password },
      { email: googleOnly.email, password },
    ]) {
      const response = await request('/login', { body: credentials });
      assert.equal(response.status, 401);
      assert.equal(response.body.error.message, 'Invalid email or password');
      assert.equal(response.rawCookies.length, 0);
    }
  });

  it('validates login input and rejects unverified users', async (t) => {
    const user = await account(t, { isEmailVerified: false });
    for (const body of [
      [],
      {},
      { email: user.email },
      { email: user.email, password: 'x'.repeat(129) },
    ]) {
      assert.equal((await request('/login', { body })).status, 400);
    }

    const unverified = await request('/login', { body: { email: user.email, password } });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.rawCookies.length, 0);
  });

  it('authenticates /me from the access cookie and excludes the password hash', async (t) => {
    const user = await account(t);
    const loggedIn = await signIn(user);
    const response = await request('/me', { method: 'GET', cookies: loggedIn.cookies });
    assert.equal(response.status, 200);
    assert.equal(response.body.user.id, user.id);
    assert.equal('passwordHash' in response.body.user, false);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  it('serves a cached profile without querying PostgreSQL or extending its TTL', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    await redisClient.expire(`userservice:profile:${user.id}`, 60);
    const originalFind = prisma.user.findUnique;
    prisma.user.findUnique = async () => {
      throw new Error('Profile cache hit should not query PostgreSQL');
    };

    let response;
    try {
      response = await request('/me', { method: 'GET', cookies: session.cookies });
    } finally {
      prisma.user.findUnique = originalFind;
    }

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.user, session.body.user);
    assert.ok((await redisClient.ttl(`userservice:profile:${user.id}`)) <= 60);
  });

  it('reloads an expired cache from PostgreSQL once and caches the fresh profile', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    await prisma.user.update({ where: { id: user.id }, data: { firstName: 'Updated' } });
    await redisClient.expire(`userservice:profile:${user.id}`, 0);
    const originalFind = prisma.user.findUnique;
    let reads = 0;
    prisma.user.findUnique = async (...args) => {
      reads += 1;
      return originalFind.apply(prisma.user, args);
    };

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await request('/me', { method: 'GET', cookies: session.cookies });
        assert.equal(response.status, 200);
        assert.equal(response.body.user.firstName, 'Updated');
      }
    } finally {
      prisma.user.findUnique = originalFind;
    }

    assert.equal(reads, 1);
    assert.equal(
      JSON.parse(await redisClient.get(`userservice:profile:${user.id}`)).firstName,
      'Updated',
    );
  });

  it('recovers from malformed or mismatched cached profiles', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    for (const value of [
      '{invalid JSON',
      JSON.stringify({ ...session.body.user, id: randomUUID() }),
      JSON.stringify({ ...session.body.user, isEmailVerified: false }),
    ]) {
      await redisClient.set(`userservice:profile:${user.id}`, value, { EX: 300 });
      const response = await request('/me', { method: 'GET', cookies: session.cookies });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.user, session.body.user);
    }
  });

  it('excludes unexpected sensitive fields from a cached profile response', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    await redisClient.set(
      `userservice:profile:${user.id}`,
      JSON.stringify({
        ...session.body.user,
        passwordHash: 'private-hash',
        googleId: 'private-identity',
        refreshToken: 'private-token',
      }),
      { EX: 300 },
    );
    const response = await request('/me', { method: 'GET', cookies: session.cookies });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.user, session.body.user);
  });

  it('allows login when only the profile cache write fails', async (t) => {
    const user = await account(t);
    const originalSet = redisClient.set;
    redisClient.set = async (key, ...args) => {
      if (key === `userservice:profile:${user.id}`) throw new Error('Cache write failed');
      return originalSet.call(redisClient, key, ...args);
    };

    let session;
    try {
      session = await signIn(user);
    } finally {
      redisClient.set = originalSet;
    }

    assert.ok(session.cookies.accessToken);
    assert.equal((await request('/me', { method: 'GET', cookies: session.cookies })).status, 200);
  });

  it('falls back to PostgreSQL when only the profile cache read fails', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    const originalGet = redisClient.get;
    redisClient.get = async (key, ...args) => {
      if (key === `userservice:profile:${user.id}`) throw new Error('Cache read failed');
      return originalGet.call(redisClient, key, ...args);
    };

    let response;
    try {
      response = await request('/me', { method: 'GET', cookies: session.cookies });
    } finally {
      redisClient.get = originalGet;
    }

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.user, session.body.user);
  });

  it('refreshes the profile cache from the database when tokens are refreshed', async (t) => {
    const user = await account(t);
    const session = await signIn(user);
    await prisma.user.update({ where: { id: user.id }, data: { firstName: 'Fresh' } });
    const refreshed = await request('/refresh', { cookies: session.cookies });
    assert.equal(refreshed.status, 200);
    const response = await request('/me', { method: 'GET', cookies: refreshed.cookies });
    assert.equal(response.status, 200);
    assert.equal(response.body.user.firstName, 'Fresh');
  });

  it('rejects deleted or unverified users when their profile cache expires', async (t) => {
    for (const remove of [true, false]) {
      const user = await account(t);
      const session = await signIn(user);
      if (remove) await prisma.user.delete({ where: { id: user.id } });
      else await prisma.user.update({ where: { id: user.id }, data: { isEmailVerified: false } });
      await redisClient.expire(`userservice:profile:${user.id}`, 0);
      const response = await request('/me', { method: 'GET', cookies: session.cookies });
      assert.equal(response.status, 401);
      assert.equal(response.cookies.accessToken, '');
      assert.equal(await redisClient.exists(`userservice:profile:${user.id}`), 0);
      assert.equal((await request('/refresh', { cookies: session.cookies })).status, 401);
    }
  });

  it('rejects missing, malformed, and wrong-type access tokens', async (t) => {
    const user = await account(t);
    const loggedIn = await signIn(user);
    for (const cookies of [
      {},
      { accessToken: 'invalid' },
      { accessToken: loggedIn.cookies.refreshToken },
      { refreshToken: loggedIn.cookies.refreshToken },
    ]) {
      assert.equal((await request('/me', { method: 'GET', cookies })).status, 401);
    }
  });

  it('rotates both cookies and keeps the session usable', async (t) => {
    const user = await account(t);
    const original = await signIn(user);
    const response = await request('/refresh', { cookies: original.cookies });
    assert.equal(response.status, 200);
    assert.notEqual(response.cookies.accessToken, original.cookies.accessToken);
    assert.notEqual(response.cookies.refreshToken, original.cookies.refreshToken);
    assert.equal((await request('/me', { method: 'GET', cookies: response.cookies })).status, 200);
    assert.equal((await request('/me', { method: 'GET', cookies: original.cookies })).status, 200);
    assert.equal('accessToken' in response.body, false);
  });

  it('renews an expired access token using the valid refresh cookie', async (t) => {
    const user = await account(t);
    const original = await signIn(user);

    const expired = signedAccess(original.cookies.accessToken, {
      exp: Math.floor(Date.now() / 1000) - 1,
    });

    const cookies = { ...original.cookies, accessToken: expired };
    assert.equal((await request('/me', { method: 'GET', cookies })).status, 401);
    const refreshed = await request('/refresh', { cookies });
    assert.equal(refreshed.status, 200);
    assert.equal((await request('/me', { method: 'GET', cookies: refreshed.cookies })).status, 200);
  });

  it('rejects expired refresh tokens and clears cookies', async (t) => {
    const user = await account(t);
    const original = await signIn(user);

    const claims = {
      ...jwt.decode(original.cookies.refreshToken),
      exp: Math.floor(Date.now() / 1000) - 1,
    };

    const token = jwt.sign(claims, config.refreshTokenSecret, { algorithm: 'HS256' });
    const response = await request('/refresh', { cookies: { refreshToken: token } });
    assert.equal(response.status, 401);
    assert.equal(response.cookies.accessToken, '');
    assert.equal(response.cookies.refreshToken, '');
  });

  it('rejects missing and wrong-type refresh cookies without revoking valid sessions', async (t) => {
    const user = await account(t);
    const original = await signIn(user);
    assert.equal((await request('/refresh')).status, 401);
    assert.equal(
      (await request('/refresh', { cookies: { refreshToken: original.cookies.accessToken } }))
        .status,
      401,
    );
    assert.equal((await request('/refresh', { cookies: original.cookies })).status, 200);
  });

  it('revokes the whole session if a rotated refresh token is replayed', async (t) => {
    const user = await account(t);
    const original = await signIn(user);
    const current = await request('/refresh', { cookies: original.cookies });
    assert.equal(current.status, 200);
    assert.equal((await request('/refresh', { cookies: original.cookies })).status, 401);

    assert.equal((await request('/me', { method: 'GET', cookies: current.cookies })).status, 401);
    assert.equal((await request('/refresh', { cookies: current.cookies })).status, 401);
  });

  it('accepts only one simultaneous refresh and detects reuse', async (t) => {
    const user = await account(t);
    const original = await signIn(user);

    const responses = await Promise.all([
      request('/refresh', { cookies: original.cookies }),
      request('/refresh', { cookies: original.cookies }),
    ]);

    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 401]);
    const winner = responses.find((response) => response.status === 200);
    assert.equal((await request('/me', { method: 'GET', cookies: winner.cookies })).status, 401);
  });

  it('logs out, clears matching cookie paths, and revokes both old tokens', async (t) => {
    const user = await account(t);
    const original = await signIn(user);
    const response = await request('/logout', { cookies: original.cookies });
    assert.equal(response.status, 200);
    assert.equal(response.cookies.accessToken, '');
    assert.equal(response.cookies.refreshToken, '');
    assert.equal(await redisClient.exists(`userservice:profile:${user.id}`), 0);
    assert.match(
      response.rawCookies.find((line) => line.startsWith('refreshToken=')),
      /Path=\/api\/v1\/auth(?:;|$)/,
    );
    assert.equal((await request('/me', { method: 'GET', cookies: original.cookies })).status, 401);
    assert.equal((await request('/refresh', { cookies: original.cookies })).status, 401);
    assert.equal((await request('/logout')).status, 200);
  });

  it('keeps separate device sessions independent', async (t) => {
    const user = await account(t);
    const first = await signIn(user);
    const second = await signIn(user);
    await request('/logout', { cookies: first.cookies });
    assert.equal((await request('/me', { method: 'GET', cookies: second.cookies })).status, 200);
    assert.equal((await request('/me', { method: 'GET', cookies: first.cookies })).status, 401);
  });

  it('rejects refresh after account deletion and expired Redis sessions', async (t) => {
    const deleted = await account(t);
    const original = await signIn(deleted);
    await prisma.user.delete({ where: { id: deleted.id } });
    assert.equal((await request('/refresh', { cookies: original.cookies })).status, 401);
    assert.equal(await redisClient.exists(`userservice:profile:${deleted.id}`), 0);

    const user = await account(t);
    const session = await signIn(user);
    const { sid } = jwt.decode(session.cookies.accessToken);
    await redisClient.expire(`userservice:session:${sid}`, 0);
    assert.equal((await request('/me', { method: 'GET', cookies: session.cookies })).status, 401);
    assert.equal((await request('/refresh', { cookies: session.cookies })).status, 401);
  });

  it('sets Secure cookies in production and clears them with the same options', async (t) => {
    const originalEnv = config.nodeEnv;
    config.nodeEnv = 'production';
    t.after(() => {
      config.nodeEnv = originalEnv;
    });
    const user = await account(t);
    const response = await signIn(user);
    for (const cookie of response.rawCookies) assert.match(cookie, /; Secure/);
    const loggedOut = await request('/logout', { cookies: response.cookies });
    for (const cookie of loggedOut.rawCookies) assert.match(cookie, /; Secure/);
  });

  it('allows credentialed frontend requests and blocks untrusted origins', async (t) => {
    const user = await account(t);
    const body = { email: user.email, password };
    for (const headers of [
      { Origin: 'https://untrusted.example' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const blocked = await request('/login', { body, headers });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.rawCookies.length, 0);
      assert.equal(blocked.headers.get('access-control-allow-origin'), null);
    }

    const allowed = await request('/login', { body, headers: { Origin: config.frontendOrigin } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), config.frontendOrigin);
    assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

    const blockedLogout = await request('/logout', {
      cookies: allowed.cookies,
      headers: { Origin: 'https://untrusted.example' },
    });

    assert.equal(blockedLogout.status, 403);
    assert.equal((await request('/me', { method: 'GET', cookies: allowed.cookies })).status, 200);
  });

  it('rejects wrong JWT algorithms, issuer, audience, type, or missing expiry', async (t) => {
    const user = await account(t);
    const original = await signIn(user);
    const withoutExpiry = { ...jwt.decode(original.cookies.accessToken) };
    delete withoutExpiry.exp;

    const tokens = [
      signedAccess(original.cookies.accessToken, { iss: 'wrong-issuer' }),
      signedAccess(original.cookies.accessToken, { aud: 'wrong-audience' }),
      signedAccess(original.cookies.accessToken, { tokenType: 'refresh' }),
      signedAccess(original.cookies.accessToken, {}, { algorithm: 'HS384' }),
      jwt.sign(withoutExpiry, config.accessTokenSecret, { algorithm: 'HS256' }),
    ];

    for (const token of tokens) {
      assert.equal(
        (await request('/me', { method: 'GET', cookies: { accessToken: token } })).status,
        401,
      );
    }
  });

  it('fails closed when token secrets are missing or identical', async (t) => {
    const user = await account(t);
    const original = config.refreshTokenSecret;
    t.after(() => {
      config.refreshTokenSecret = original;
    });
    config.refreshTokenSecret = '';
    assert.equal((await request('/login', { body: { email: user.email, password } })).status, 503);
    config.refreshTokenSecret = config.accessTokenSecret;
    const response = await request('/login', { body: { email: user.email, password } });
    assert.equal(response.status, 503);
    assert.equal(response.rawCookies.length, 0);
  });
});
