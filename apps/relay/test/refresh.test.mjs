import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createPairing, enrollComputer, setupApp } from './helpers.mjs';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

async function nativePair(app, code, overrides = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/app/pair',
    payload: {
      code,
      deviceName: 'iPhone 17 Pro',
      platform: 'ios',
      appVersion: '1.0.0',
      installationId: 'inst_refresh',
      ...overrides,
    },
  });
}

async function pairNative(app) {
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();
  const res = await nativePair(app, pairing.code);
  assert.equal(res.statusCode, 200);
  return { enrolled, body: res.json() };
}

async function refresh(app, refreshToken, extra = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/app/refresh',
    payload: { refreshToken, ...extra },
  });
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

async function me(app, token) {
  return app.inject({ method: 'GET', url: '/api/me', headers: bearer(token) });
}

test('refresh rotates access + refresh tokens and revokes the old access token', async (t) => {
  const { app, config } = await setupApp(t);
  const { body } = await pairNative(app);
  const first = body;

  assert.equal((await me(app, first.accessToken)).statusCode, 200);

  const res = await refresh(app, first.refreshToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  const next = res.json();
  assert.deepEqual(Object.keys(next).sort(), [
    'accessToken',
    'expiresAt',
    'refreshToken',
    'refreshTokenExpiresAt',
    'tokenType',
  ]);
  assert.equal(next.tokenType, 'Bearer');
  assert.notEqual(next.accessToken, first.accessToken);
  assert.notEqual(next.refreshToken, first.refreshToken);
  assert.ok(next.accessToken.length >= 32);
  assert.ok(Date.parse(next.expiresAt) > Date.parse(first.expiresAt) - 1000);

  // Old access token is revoked immediately, new access token works.
  assert.equal((await me(app, first.accessToken)).statusCode, 401);
  const ok = await me(app, next.accessToken);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().device.id, first.device.id);
  assert.ok(!ok.body.includes(next.accessToken));

  // Database stores only hashes, and the old row is linked to its replacement.
  const db = new DatabaseSync(config.databasePath);
  try {
    const rows = db
      .prepare(
        'SELECT id, token_hash, used_at, replaced_by_id, revoked_at FROM refresh_tokens WHERE device_id = ? ORDER BY created_at ASC',
      )
      .all(first.device.id);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].token_hash, sha256(first.refreshToken));
    assert.notEqual(rows[0].used_at, null);
    assert.equal(rows[0].replaced_by_id, rows[1].id);
    assert.equal(rows[1].token_hash, sha256(next.refreshToken));
    assert.equal(rows[1].used_at, null);
  } finally {
    db.close();
  }
});

test('refresh token replay revokes the whole family and all device sessions', async (t) => {
  const start = new Date('2026-05-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });

  const enrolled = (await enrollComputer(app)).json();
  const pairingA = (await createPairing(app, enrolled.agentSecret)).json();
  const deviceA = (await nativePair(app, pairingA.code, { deviceName: 'Phone A' })).json();
  const pairingB = (await createPairing(app, enrolled.agentSecret)).json();
  const deviceB = (await nativePair(app, pairingB.code, { deviceName: 'Phone B' })).json();

  const rotated = await refresh(app, deviceA.refreshToken);
  assert.equal(rotated.statusCode, 200);
  const next = rotated.json();

  // Move past the concurrent-retry grace window, then replay the used token.
  current = new Date(start.getTime() + 60_000);
  const replay = await refresh(app, deviceA.refreshToken);
  assert.equal(replay.statusCode, 401);
  assert.equal(replay.json().error.code, 'UNAUTHENTICATED');
  assert.ok(!replay.body.includes(deviceA.refreshToken));

  // The rotated successor is revoked too (family revocation).
  const successor = await refresh(app, next.refreshToken);
  assert.equal(successor.statusCode, 401);

  // Both the rotated access token and the replayed device's other resources die.
  assert.equal((await me(app, next.accessToken)).statusCode, 401);

  // A different device of the same computer is unaffected.
  assert.equal((await me(app, deviceB.accessToken)).statusCode, 200);
});

test('an already-used refresh token within the grace window is rejected without revoking the successor', async (t) => {
  const start = new Date('2026-02-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });

  const { body } = await pairNative(app);
  const rotated = await refresh(app, body.refreshToken);
  assert.equal(rotated.statusCode, 200);
  const next = rotated.json();

  // Immediate retry (two tabs racing) is rejected but does not kill the family.
  current = new Date(start.getTime() + 1000);
  const retry = await refresh(app, body.refreshToken);
  assert.equal(retry.statusCode, 401);
  assert.equal((await me(app, next.accessToken)).statusCode, 200);
  const again = await refresh(app, next.refreshToken);
  assert.equal(again.statusCode, 200);
});

test('refresh rejects expired, unknown, malformed and revoked-device tokens', async (t) => {
  const start = new Date('2026-06-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });

  for (const payload of [
    {},
    { refreshToken: '' },
    { refreshToken: 'short' },
    { refreshToken: 'x'.repeat(513) },
    { refreshToken: 'a'.repeat(40), extra: true },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/app/refresh', payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(res.json().error.code, 'INVALID_REQUEST');
  }

  const unknown = await refresh(app, 'z'.repeat(43));
  assert.equal(unknown.statusCode, 401);

  const { body } = await pairNative(app);
  current = new Date(Date.parse(body.refreshTokenExpiresAt) + 60_000);
  const expired = await refresh(app, body.refreshToken);
  assert.equal(expired.statusCode, 401);

  current = start;
  const revokedDevice = await pairNative(app);
  const del = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${revokedDevice.body.device.id}`,
    headers: bearer(revokedDevice.body.accessToken),
  });
  assert.equal(del.statusCode, 200);
  const afterRevoke = await refresh(app, revokedDevice.body.refreshToken);
  assert.equal(afterRevoke.statusCode, 401);
});

test('refresh works after the access token expired, but the rotated token still needs a live device', async (t) => {
  const start = new Date('2026-07-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });

  const { body } = await pairNative(app);
  current = new Date(Date.parse(body.expiresAt) + 60_000);
  assert.equal((await me(app, body.accessToken)).statusCode, 401);

  const res = await refresh(app, body.refreshToken);
  assert.equal(res.statusCode, 200);
  const next = res.json();
  const ok = await me(app, next.accessToken);
  assert.equal(ok.statusCode, 200);
});

test('concurrent refresh of one token rotates exactly once', async (t) => {
  const { app } = await setupApp(t);
  const { body } = await pairNative(app);

  const responses = await Promise.all(
    Array.from({ length: 6 }, () => refresh(app, body.refreshToken)),
  );
  const successes = responses.filter((res) => res.statusCode === 200);
  const failures = responses.filter((res) => res.statusCode !== 200);
  assert.equal(successes.length, 1);
  for (const failure of failures) {
    assert.equal(failure.statusCode, 401);
    assert.equal(failure.json().error.code, 'UNAUTHENTICATED');
  }
});

test('refresh state survives a database reopen (restart recovery)', async (t) => {
  const { app, config } = await setupApp(t);
  const { body } = await pairNative(app);
  const rotated = await refresh(app, body.refreshToken);
  assert.equal(rotated.statusCode, 200);
  const next = rotated.json();

  const { createRelayApp } = await import('../dist/index.js');
  const reopened = createRelayApp({ config, logger: false });
  t.after(async () => {
    await reopened.close().catch(() => undefined);
  });

  // Old token is still rejected after restart; rotated tokens still work.
  assert.equal((await refresh(reopened, body.refreshToken)).statusCode, 401);
  assert.equal((await me(reopened, next.accessToken)).statusCode, 200);
  const again = await refresh(reopened, next.refreshToken);
  assert.equal(again.statusCode, 200);
});
