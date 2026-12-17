import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORIGIN,
  createPairing,
  enrollComputer,
  parseSetCookie,
  redeem,
  setupApp,
} from './helpers.mjs';

async function login(app, deviceName = 'iPhone') {
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();
  const redeemed = await redeem(app, pairing.code, { deviceName });
  assert.equal(redeemed.statusCode, 200);
  const cookie = parseSetCookie(redeemed);
  const { csrfToken } = redeemed.json();
  return {
    computerId: enrolled.computerId,
    cookie,
    csrfToken,
    cookieHeader: `${cookie.name}=${cookie.value}`,
  };
}

function writeHeaders(auth, extra = {}) {
  return {
    cookie: auth.cookieHeader,
    origin: ORIGIN,
    'x-csrf-token': auth.csrfToken,
    ...extra,
  };
}

test('business reads require authentication', async (t) => {
  const { app } = await setupApp(t);
  for (const url of ['/api/computer', '/api/workspaces', '/api/sessions', '/api/events']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 401, url);
    assert.equal(res.json().error.code, 'UNAUTHENTICATED', url);
  }

  const ticket = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: { origin: ORIGIN },
  });
  assert.equal(ticket.statusCode, 401);
  assert.equal(ticket.json().error.code, 'UNAUTHENTICATED');

  const sync = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { origin: ORIGIN, 'idempotency-key': 'k-1' },
    payload: {},
  });
  assert.equal(sync.statusCode, 401);
  assert.equal(sync.json().error.code, 'UNAUTHENTICATED');
});

test('business writes reject wrong origin and wrong CSRF', async (t) => {
  const { app } = await setupApp(t);
  const auth = await login(app);

  const wrongOrigin = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: {
      cookie: auth.cookieHeader,
      origin: 'http://evil.example',
      'x-csrf-token': auth.csrfToken,
    },
  });
  assert.equal(wrongOrigin.statusCode, 403);
  assert.equal(wrongOrigin.json().error.code, 'FORBIDDEN_ORIGIN');

  const missingOrigin = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: { cookie: auth.cookieHeader, 'x-csrf-token': auth.csrfToken },
  });
  assert.equal(missingOrigin.statusCode, 403);
  assert.equal(missingOrigin.json().error.code, 'FORBIDDEN_ORIGIN');

  const wrongCsrf = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: {
      cookie: auth.cookieHeader,
      origin: ORIGIN,
      'x-csrf-token': 'not-the-token',
      'idempotency-key': 'k-origin-test',
    },
    payload: {},
  });
  assert.equal(wrongCsrf.statusCode, 403);
  assert.equal(wrongCsrf.json().error.code, 'CSRF_INVALID');

  const missingCsrf = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: { cookie: auth.cookieHeader, origin: ORIGIN },
  });
  assert.equal(missingCsrf.statusCode, 403);
  assert.equal(missingCsrf.json().error.code, 'CSRF_INVALID');
});

test('online fixture is of course offline without an agent socket', async (t) => {
  const { app } = await setupApp(t);
  const auth = await login(app);

  const res = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: writeHeaders(auth, { 'idempotency-key': 'k-offline' }),
    payload: {},
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error.code, 'COMPUTER_OFFLINE');
  assert.equal(res.json().error.retryable, true);

  const create = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: writeHeaders(auth, { 'idempotency-key': 'k-offline-create' }),
    payload: { workspaceId: 'ws_1', prompt: '你好' },
  });
  assert.equal(create.statusCode, 409);
  assert.equal(create.json().error.code, 'COMPUTER_OFFLINE');
});

test('write routes require a non-empty Idempotency-Key', async (t) => {
  const { app } = await setupApp(t);
  const auth = await login(app);

  const missing = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: writeHeaders(auth),
    payload: {},
  });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error.code, 'INVALID_REQUEST');

  const blank = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: writeHeaders(auth, { 'idempotency-key': '   ' }),
    payload: {},
  });
  assert.equal(blank.statusCode, 400);

  const tooLong = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: writeHeaders(auth, { 'idempotency-key': 'x'.repeat(129) }),
    payload: {},
  });
  assert.equal(tooLong.statusCode, 400);
});

test('read routes return empty initial state for a paired computer', async (t) => {
  const { app } = await setupApp(t);
  const auth = await login(app);
  const headers = { cookie: auth.cookieHeader };

  const computer = await app.inject({ method: 'GET', url: '/api/computer', headers });
  assert.equal(computer.statusCode, 200);
  assert.equal(computer.json().id, auth.computerId);
  assert.equal(computer.json().status, 'offline');

  const workspaces = await app.inject({ method: 'GET', url: '/api/workspaces', headers });
  assert.equal(workspaces.statusCode, 200);
  assert.deepEqual(workspaces.json(), { items: [], stale: true });

  const sessions = await app.inject({ method: 'GET', url: '/api/sessions', headers });
  assert.equal(sessions.statusCode, 200);
  assert.deepEqual(sessions.json(), { items: [], stale: true });

  const events = await app.inject({ method: 'GET', url: '/api/events?after=0', headers });
  assert.equal(events.statusCode, 200);
  assert.deepEqual(events.json(), { items: [] });

  const missingSession = await app.inject({
    method: 'GET',
    url: '/api/sessions/ses_missing',
    headers,
  });
  assert.equal(missingSession.statusCode, 404);
  assert.equal(missingSession.json().error.code, 'NOT_FOUND');
});

test('realtime ticket has the shared shape and requires cookie, origin and CSRF', async (t) => {
  const { app } = await setupApp(t);
  const auth = await login(app);

  const res = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: writeHeaders(auth),
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'ticket']);
  assert.equal(typeof body.ticket, 'string');
  assert.ok(body.ticket.length > 20);
  assert.equal(typeof body.expiresAt, 'string');
  const expiresAt = Date.parse(body.expiresAt);
  assert.ok(Number.isFinite(expiresAt));
  assert.ok(expiresAt > Date.now());
  assert.equal(res.headers['cache-control'], 'no-store');
});
