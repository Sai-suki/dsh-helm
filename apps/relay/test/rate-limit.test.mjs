import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../dist/rate-limit.js';
import { ENROLL_TOKEN, createPairing, enrollComputer, setupApp } from './helpers.mjs';

test('RateLimiter fixed window, boundary and expiry', () => {
  let nowMs = 0;
  const limiter = new RateLimiter({ now: () => nowMs });
  const rule = { limit: 2, windowMs: 60_000 };

  assert.equal(limiter.consume('k', rule).allowed, true);
  assert.equal(limiter.consume('k', rule).allowed, true);
  const denied = limiter.consume('k', rule);
  assert.equal(denied.allowed, false);
  assert.equal(denied.remaining, 0);
  assert.equal(denied.retryAfterSeconds, 60);

  // A denied request does not extend the window.
  nowMs = 59_000;
  assert.equal(limiter.consume('k', rule).allowed, false);
  nowMs = 60_000;
  assert.equal(limiter.consume('k', rule).allowed, true);
});

test('RateLimiter bounds memory by sweeping expired buckets and evicting the oldest', () => {
  let nowMs = 0;
  const limiter = new RateLimiter({ now: () => nowMs, maxKeys: 3 });
  const rule = { limit: 5, windowMs: 1000 };
  for (const key of ['a', 'b', 'c', 'd', 'e']) limiter.consume(key, rule);
  assert.ok(limiter.size() <= 3);
  // Expired buckets are swept when a new bucket is created.
  nowMs = 2000;
  limiter.consume('fresh', rule);
  assert.equal(limiter.size(), 1);

  limiter.reset();
  assert.equal(limiter.size(), 0);
});

test('pairing codes are rate limited per client with Retry-After and no secret leakage', async (t) => {
  const { app } = await setupApp(t, {
    rateLimits: { pairingCode: { limit: 2, windowMs: 60_000 } },
  });
  const enrolled = (await enrollComputer(app)).json();

  for (let index = 0; index < 2; index += 1) {
    const ok = await createPairing(app, enrolled.agentSecret);
    assert.equal(ok.statusCode, 200);
  }
  const limited = await createPairing(app, enrolled.agentSecret);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'RATE_LIMITED');
  assert.equal(limited.json().error.retryable, true);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.ok(!limited.body.includes(enrolled.agentSecret));
});

test('redeem, native pair, enroll and refresh are each bounded', async (t) => {
  const { app } = await setupApp(t, {
    rateLimits: {
      enroll: { limit: 1, windowMs: 60_000 },
      redeem: { limit: 1, windowMs: 60_000 },
      nativePair: { limit: 1, windowMs: 60_000 },
      refresh: { limit: 1, windowMs: 60_000 },
    },
  });
  const enrolled = await enrollComputer(app);
  assert.equal(enrolled.statusCode, 200);
  const secondEnroll = await enrollComputer(app);
  assert.equal(secondEnroll.statusCode, 429);
  assert.equal(secondEnroll.json().error.code, 'RATE_LIMITED');

  const body = { code: '12345678', deviceName: 'Phone' };
  const firstPair = await app.inject({ method: 'POST', url: '/api/app/pair', payload: { ...body, platform: 'ios' } });
  assert.equal(firstPair.statusCode, 400); // wrong code, but counted
  const secondPair = await app.inject({ method: 'POST', url: '/api/app/pair', payload: { ...body, platform: 'ios' } });
  assert.equal(secondPair.statusCode, 429);

  const redeemPayload = { code: '12345678', deviceName: 'Phone' };
  const firstRedeem = await app.inject({
    method: 'POST',
    url: '/api/pairing/redeem',
    headers: { origin: 'http://localhost:8787' },
    payload: redeemPayload,
  });
  assert.equal(firstRedeem.statusCode, 400);
  const secondRedeem = await app.inject({
    method: 'POST',
    url: '/api/pairing/redeem',
    headers: { origin: 'http://localhost:8787' },
    payload: redeemPayload,
  });
  assert.equal(secondRedeem.statusCode, 429);

  const refreshBody = { refreshToken: 'r'.repeat(40) };
  const firstRefresh = await app.inject({ method: 'POST', url: '/api/app/refresh', payload: refreshBody });
  assert.equal(firstRefresh.statusCode, 401);
  const secondRefresh = await app.inject({ method: 'POST', url: '/api/app/refresh', payload: refreshBody });
  assert.equal(secondRefresh.statusCode, 429);
  assert.equal(secondRefresh.json().error.code, 'RATE_LIMITED');
});

test('RATE_LIMIT_ENABLED=false disables credential rate limits', async (t) => {
  const { app } = await setupApp(t, {
    env: { RATE_LIMIT_ENABLED: 'false' },
    rateLimits: { enroll: { limit: 1, windowMs: 60_000 } },
  });
  for (let index = 0; index < 3; index += 1) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/agents/enroll',
      headers: { 'x-enroll-token': ENROLL_TOKEN },
      payload: { name: `Mac ${String(index)}`, agentVersion: '0.1.0', dshVersion: '', capabilities: [] },
    });
    assert.equal(res.statusCode, 200);
  }
});
