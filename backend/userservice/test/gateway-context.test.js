const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { describe, it } = require('node:test');
const express = require('express');
const config = require('../config');
const gatewayContext = require('../middleware/gatewayContext');
const { requireGatewayUser } = require('../../shared/gatewayIdentity');

describe('trusted API gateway context', () => {
  async function fixture(t, required) {
    const previous = {
      gatewaySharedSecret: config.gatewaySharedSecret,
      requireGateway: config.requireGateway,
    };

    config.gatewaySharedSecret = randomBytes(48).toString('hex');
    config.requireGateway = required;
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(gatewayContext);
    app.get('/ip', (req, res) => res.json({ ip: req.ip }));
    app.get('/health', (req, res) => res.json({ status: 'ok' }));
    app.get('/me', requireGatewayUser, (req, res) => res.json(req.auth));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(async () => {
      Object.assign(config, previous);
      await new Promise((resolve) => server.close(resolve));
    });
    return { url: `http://localhost:${server.address().port}`, secret: config.gatewaySharedSecret };
  }

  it('ignores spoofed forwarding headers on direct development requests', async (t) => {
    const f = await fixture(t, false);

    const response = await fetch(f.url + '/ip', {
      headers: { 'X-Forwarded-For': '203.0.113.5', 'X-Gateway-Key': 'spoofed' },
    });

    assert.equal(response.status, 200);
    assert.notEqual((await response.json()).ip, '203.0.113.5');
  });
  it('accepts a forwarded client IP only with the shared gateway secret', async (t) => {
    const f = await fixture(t, true);

    const response = await fetch(f.url + '/ip', {
      headers: { 'X-Forwarded-For': '203.0.113.5', 'X-Gateway-Key': f.secret },
    });

    assert.equal(response.status, 200);
    assert.equal((await response.json()).ip, '203.0.113.5');
  });
  it('blocks gateway bypass when required and retains the health endpoint', async (t) => {
    const f = await fixture(t, true);
    for (const headers of [{}, { 'X-Gateway-Key': 'invalid' }]) {
      const response = await fetch(f.url + '/ip', { headers });
      assert.equal(response.status, 403);
      await response.text();
    }

    const health = await fetch(f.url + '/health');
    assert.equal(health.status, 200);
    await health.text();
  });

  it('rejects spoofed identity even when direct development requests are enabled', async (t) => {
    const f = await fixture(t, false);

    const response = await fetch(f.url + '/me', {
      headers: {
        'X-User-ID': randomUUID(),
        'X-Session-ID': randomUUID(),
        Cookie: 'accessToken=anything',
      },
    });

    assert.equal(response.status, 401);
    await response.text();
  });

  it('accepts only complete, valid identity from an authenticated gateway', async (t) => {
    const f = await fixture(t, true);
    const userId = randomUUID();
    const sessionId = randomUUID();
    for (const identity of [
      {},
      { 'X-User-ID': userId },
      { 'X-User-ID': 'invalid', 'X-Session-ID': sessionId },
    ]) {
      const response = await fetch(f.url + '/me', {
        headers: { 'X-Gateway-Key': f.secret, ...identity },
      });

      assert.equal(response.status, 401);
      await response.text();
    }

    const response = await fetch(f.url + '/me', {
      headers: {
        'X-Gateway-Key': f.secret,
        'X-User-ID': userId,
        'X-Session-ID': sessionId,
      },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { userId, sessionId });
  });
});
