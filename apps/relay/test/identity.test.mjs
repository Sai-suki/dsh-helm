import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  ENROLL_TOKEN,
  ORIGIN,
  createPairing,
  enrollComputer,
  parseSetCookie,
  redeem,
  setupApp,
} from './helpers.mjs';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

function headerValue(res, name) {
  const value = res.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function pairDevice(app, agentSecret, deviceName) {
  const pairing = await createPairing(app, agentSecret);
  assert.equal(pairing.statusCode, 200);
  const { code } = pairing.json();
  const redeemed = await redeem(app, code, { deviceName });
  assert.equal(redeemed.statusCode, 200);
  const cookie = parseSetCookie(redeemed);
  const body = redeemed.json();
  return { cookie, csrfToken: body.csrfToken, body };
}

test('healthz returns ok and no-store', async (t) => {
  const { app } = await setupApp(t);
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, status: 'ok' });
  assert.equal(headerValue(res, 'cache-control'), 'no-store');
});

test('enroll is disabled when ENROLL_TOKEN is unset', async (t) => {
  const { app } = await setupApp(t, { env: { ENROLL_TOKEN: '' } });
  const res = await app.inject({
    method: 'POST',
    url: '/api/agents/enroll',
    headers: { 'x-enroll-token': 'anything' },
    payload: { name: 'Mac', agentVersion: '0.1.0', dshVersion: '1.0.0', capabilities: [] },
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error.code, 'ENROLL_DISABLED');
  assert.equal(headerValue(res, 'cache-control'), 'no-store');
});

test('enroll rejects a wrong token and returns the agent secret only once', async (t) => {
  const { app } = await setupApp(t);

  const wrong = await app.inject({
    method: 'POST',
    url: '/api/agents/enroll',
    headers: { 'x-enroll-token': 'wrong-token' },
    payload: { name: 'Mac', agentVersion: '0.1.0', dshVersion: '1.0.0', capabilities: [] },
  });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().error.code, 'INVALID_ENROLL_TOKEN');
  assert.ok(!wrong.body.includes(ENROLL_TOKEN));

  const enrolled = await enrollComputer(app);
  assert.equal(enrolled.statusCode, 200);
  const body = enrolled.json();
  assert.deepEqual(Object.keys(body).sort(), ['agentSecret', 'computerId']);
  assert.equal(typeof body.agentSecret, 'string');
  assert.ok(body.agentSecret.length > 20);

  // The secret is not a session credential and cannot be fetched again.
  const me = await app.inject({ method: 'GET', url: '/api/me' });
  assert.equal(me.statusCode, 401);
});

test('pairing code generation requires the bearer agent secret', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();

  const missing = await app.inject({ method: 'POST', url: '/api/agent/pairing-codes' });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.json().error.code, 'UNAUTHENTICATED');

  const wrong = await app.inject({
    method: 'POST',
    url: '/api/agent/pairing-codes',
    headers: { authorization: 'Bearer not-the-secret' },
  });
  assert.equal(wrong.statusCode, 401);

  const ok = await createPairing(app, enrolled.agentSecret);
  assert.equal(ok.statusCode, 200);
  const pairing = ok.json();
  assert.match(pairing.code, /^\d{8}$/);
  assert.equal(pairing.pairUrl, `${ORIGIN}/pair?code=${pairing.code}`);
  assert.ok(Date.parse(pairing.expiresAt) > Date.now());
});

test('redeem sets a secure cookie, stores only hashes, and exposes me/devices', async (t) => {
  const { app, config } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  const redeemed = await redeem(app, pairing.code, { deviceName: 'iPhone' });
  assert.equal(redeemed.statusCode, 200);
  const body = redeemed.json();
  assert.equal(body.device.name, 'iPhone');
  assert.equal(body.computer.id, enrolled.computerId);
  assert.equal(typeof body.csrfToken, 'string');

  const cookie = parseSetCookie(redeemed);
  assert.equal(cookie.name, 'helm_session');
  assert.ok(cookie.value.length > 20);
  assert.ok(cookie.attrs.includes('Path=/'));
  assert.ok(cookie.attrs.includes('HttpOnly'));
  assert.ok(cookie.attrs.includes('SameSite=Lax'));
  assert.ok(cookie.attrs.includes(`Max-Age=${config.sessionTtlSeconds}`));
  assert.ok(!cookie.attrs.includes('Secure'));

  const sessionToken = decodeURIComponent(cookie.value);
  const db = new DatabaseSync(config.databasePath);
  try {
    const session = db
      .prepare('SELECT token_hash, csrf_token_hash FROM device_sessions WHERE device_id = ?')
      .get(body.device.id);
    assert.ok(session);
    assert.notEqual(session.token_hash, sessionToken);
    assert.equal(session.token_hash, sha256(sessionToken));
    assert.notEqual(session.csrf_token_hash, body.csrfToken);
    assert.equal(session.csrf_token_hash, sha256(body.csrfToken));

    const computer = db
      .prepare('SELECT agent_secret_hash FROM computers WHERE id = ?')
      .get(enrolled.computerId);
    assert.ok(computer);
    assert.notEqual(computer.agent_secret_hash, enrolled.agentSecret);
    assert.equal(computer.agent_secret_hash, sha256(enrolled.agentSecret));

    const pairingRow = db.prepare('SELECT code_hash FROM pairing_codes WHERE computer_id = ?').get(
      enrolled.computerId,
    );
    assert.ok(pairingRow);
    assert.notEqual(pairingRow.code_hash, pairing.code);
    assert.equal(pairingRow.code_hash, sha256(pairing.code));
  } finally {
    db.close();
  }

  const me = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().device.id, body.device.id);
  assert.equal(headerValue(me, 'cache-control'), 'no-store');

  const devices = await app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(devices.statusCode, 200);
  assert.deepEqual(
    devices.json().devices.map((device) => device.id),
    [body.device.id],
  );
});

test('production redeem sets Secure cookie', async (t) => {
  const { app } = await setupApp(t, { env: { NODE_ENV: 'production' } });
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();
  const redeemed = await redeem(app, pairing.code);
  assert.equal(redeemed.statusCode, 200);
  assert.ok(parseSetCookie(redeemed).attrs.includes('Secure'));
});

test('redeem rejects a replayed code', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  const first = await redeem(app, pairing.code);
  assert.equal(first.statusCode, 200);

  const replay = await redeem(app, pairing.code, { deviceName: 'Second' });
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error.code, 'PAIRING_UNAVAILABLE');
  assert.equal(headerValue(replay, 'set-cookie'), undefined);
});

test('redeem rejects an expired code', async (t) => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  current = new Date(Date.parse(pairing.expiresAt) + 1000);
  const res = await redeem(app, pairing.code);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'PAIRING_UNAVAILABLE');
});

test('redeem requires the exact public Origin', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  const missing = await app.inject({
    method: 'POST',
    url: '/api/pairing/redeem',
    payload: { code: pairing.code, deviceName: 'iPhone' },
  });
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().error.code, 'FORBIDDEN_ORIGIN');

  const wrong = await redeem(app, pairing.code, { origin: 'https://evil.example' });
  assert.equal(wrong.statusCode, 403);
  assert.equal(wrong.json().error.code, 'FORBIDDEN_ORIGIN');

  // The failed Origin attempts must not consume the code.
  const ok = await redeem(app, pairing.code);
  assert.equal(ok.statusCode, 200);
});

test('session endpoints reject missing or unknown cookies', async (t) => {
  const { app } = await setupApp(t);

  for (const url of ['/api/me', '/api/devices']) {
    const missing = await app.inject({ method: 'GET', url });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error.code, 'UNAUTHENTICATED');

    const bogus = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: 'helm_session=not-a-real-token' },
    });
    assert.equal(bogus.statusCode, 401);
  }
});

test('device delete enforces cookie, Origin and CSRF, then revokes sessions', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const deviceA = await pairDevice(app, enrolled.agentSecret, 'iPhone A');
  const deviceB = await pairDevice(app, enrolled.agentSecret, 'iPhone B');

  const cookieA = `${deviceA.cookie.name}=${deviceA.cookie.value}`;
  const cookieB = `${deviceB.cookie.name}=${deviceB.cookie.value}`;
  const idA = deviceA.body.device.id;
  const idB = deviceB.body.device.id;

  const list = await app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: { cookie: cookieA },
  });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(
    list.json().devices.map((device) => device.id).sort(),
    [idA, idB].sort(),
  );

  // No cookie.
  const noCookie = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idB}`,
    headers: { origin: ORIGIN, 'x-csrf-token': deviceA.csrfToken },
  });
  assert.equal(noCookie.statusCode, 401);

  // Wrong Origin.
  const wrongOrigin = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idB}`,
    headers: {
      cookie: cookieA,
      origin: 'https://evil.example',
      'x-csrf-token': deviceA.csrfToken,
    },
  });
  assert.equal(wrongOrigin.statusCode, 403);
  assert.equal(wrongOrigin.json().error.code, 'FORBIDDEN_ORIGIN');

  // Missing CSRF.
  const noCsrf = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idB}`,
    headers: { cookie: cookieA, origin: ORIGIN },
  });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(noCsrf.json().error.code, 'CSRF_INVALID');

  // Wrong CSRF.
  const wrongCsrf = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idB}`,
    headers: { cookie: cookieA, origin: ORIGIN, 'x-csrf-token': deviceB.csrfToken },
  });
  assert.equal(wrongCsrf.statusCode, 403);
  assert.equal(wrongCsrf.json().error.code, 'CSRF_INVALID');

  // Revoke device B from device A.
  const revokeB = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idB}`,
    headers: { cookie: cookieA, origin: ORIGIN, 'x-csrf-token': deviceA.csrfToken },
  });
  assert.equal(revokeB.statusCode, 200);
  assert.deepEqual(revokeB.json(), { ok: true });

  const bAfter = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie: cookieB },
  });
  assert.equal(bAfter.statusCode, 401);

  const aStillValid = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie: cookieA },
  });
  assert.equal(aStillValid.statusCode, 200);

  // Revoking the current device clears the cookie and invalidates the session.
  const revokeSelf = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${idA}`,
    headers: { cookie: cookieA, origin: ORIGIN, 'x-csrf-token': deviceA.csrfToken },
  });
  assert.equal(revokeSelf.statusCode, 200);
  const cleared = parseSetCookie(revokeSelf);
  assert.equal(cleared.value, '');
  assert.ok(cleared.attrs.includes('Max-Age=0'));

  const aAfter = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie: cookieA },
  });
  assert.equal(aAfter.statusCode, 401);
});

test('unexpected errors return a generic body without secrets or stack', async (t) => {
  const { app } = await setupApp(t, { env: { NODE_ENV: 'production' } });
  const enrolled = (await enrollComputer(app)).json();
  const device = await pairDevice(app, enrolled.agentSecret, 'iPhone');
  const cookie = `${device.cookie.name}=${device.cookie.value}`;

  // Simulate an internal failure after a valid session exists.
  app.closeDatabase();
  const res = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie },
  });

  assert.equal(res.statusCode, 500);
  const body = res.json();
  assert.deepEqual(body, {
    error: {
      code: 'INTERNAL_ERROR',
      message: '服务暂时不可用，请稍后重试',
      retryable: false,
    },
  });
  assert.equal(headerValue(res, 'cache-control'), 'no-store');
  for (const secret of [
    ENROLL_TOKEN,
    enrolled.agentSecret,
    device.csrfToken,
    decodeURIComponent(device.cookie.value),
    'stack',
    'database',
  ]) {
    assert.ok(!res.body.includes(secret), `error response leaked ${secret}`);
  }
});

test('malformed JSON produces a generic client error', async (t) => {
  const { app } = await setupApp(t);
  const res = await app.inject({
    method: 'POST',
    url: '/api/pairing/redeem',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: '{not json',
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'INVALID_REQUEST');
  assert.ok(!res.body.includes('stack'));
  assert.equal(headerValue(res, 'cache-control'), 'no-store');
});
