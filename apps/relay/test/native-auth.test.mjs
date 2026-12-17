import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import {
  ENROLL_TOKEN,
  ORIGIN,
  createPairing,
  enrollComputer,
  makeApp,
  parseSetCookie,
  redeem,
  setupApp,
} from './helpers.mjs';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const MIN_NATIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function headerValue(res, name) {
  const value = res.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function nativePair(app, code, overrides = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/app/pair',
    payload: {
      code,
      deviceName: 'iPhone 17 Pro',
      platform: 'ios',
      appVersion: '1.0.0',
      installationId: 'inst_abcdef',
      ...overrides,
    },
  });
}

async function pairNativeDevice(app, agentSecret, deviceName = 'iPhone 17 Pro') {
  const pairing = await createPairing(app, agentSecret);
  assert.equal(pairing.statusCode, 200);
  const res = await nativePair(app, pairing.json().code, { deviceName });
  assert.equal(res.statusCode, 200);
  return res.json();
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

async function login(app) {
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();
  const redeemed = await redeem(app, pairing.code, { deviceName: 'Web iPhone' });
  assert.equal(redeemed.statusCode, 200);
  const cookie = parseSetCookie(redeemed);
  const { csrfToken } = redeemed.json();
  return {
    computerId: enrolled.computerId,
    agentSecret: enrolled.agentSecret,
    cookie,
    csrfToken,
    cookieHeader: `${cookie.name}=${cookie.value}`,
  };
}

/* -------------------------------------------------------------------------- */
/* Pairing                                                                    */
/* -------------------------------------------------------------------------- */

test('native pair returns a bearer token without any cookie', async (t) => {
  const { app, config } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  // No Origin header, no CSRF token, no cookie.
  const res = await nativePair(app, pairing.code);
  assert.equal(res.statusCode, 200);
  assert.equal(headerValue(res, 'set-cookie'), undefined);
  assert.equal(headerValue(res, 'cache-control'), 'no-store');

  const body = res.json();
  assert.deepEqual(
    Object.keys(body).sort(),
    [
      'accessToken',
      'capabilities',
      'computer',
      'device',
      'expiresAt',
      'refreshToken',
      'refreshTokenExpiresAt',
      'unsupportedCapabilities',
    ],
  );
  assert.equal(body.computer.id, enrolled.computerId);
  assert.equal(body.device.name, 'iPhone 17 Pro');
  assert.deepEqual(body.capabilities, ['sessions.read', 'commands.write']);
  assert.deepEqual(body.unsupportedCapabilities, []);
  assert.equal(typeof body.accessToken, 'string');
  assert.ok(body.accessToken.length >= 32);
  assert.equal(typeof body.refreshToken, 'string');
  assert.ok(body.refreshToken.length >= 32);
  assert.ok(Date.parse(body.refreshTokenExpiresAt) > Date.parse(body.expiresAt));
  assert.ok(!JSON.stringify(body).includes('csrfToken'));

  const expiresAt = Date.parse(body.expiresAt);
  assert.ok(Number.isFinite(expiresAt));
  assert.ok(expiresAt - Date.now() >= MIN_NATIVE_TTL_MS - 60_000);
  assert.ok(expiresAt <= Date.now() + config.sessionTtlSeconds * 1000 + 60_000);

  // Server stores only the hash of the opaque token.
  const db = new DatabaseSync(config.databasePath);
  try {
    const row = db
      .prepare(
        'SELECT token_hash, platform, app_version, installation_id FROM device_sessions WHERE device_id = ?',
      )
      .get(body.device.id);
    assert.ok(row);
    assert.notEqual(row.token_hash, body.accessToken);
    assert.equal(row.token_hash, sha256(body.accessToken));
    assert.equal(row.platform, 'ios');
    assert.equal(row.app_version, '1.0.0');
    assert.equal(row.installation_id, 'inst_abcdef');

    // Only the refresh token hash is stored, never the token itself.
    const refresh = db
      .prepare('SELECT token_hash, used_at, revoked_at FROM refresh_tokens WHERE device_id = ?')
      .all(body.device.id);
    assert.equal(refresh.length, 1);
    assert.equal(refresh[0].token_hash, sha256(body.refreshToken));
    assert.equal(refresh[0].used_at, null);
    assert.equal(refresh[0].revoked_at, null);
  } finally {
    db.close();
  }

  // The token itself never appears in an error response.
  const unauth = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: bearer(body.accessToken),
  });
  assert.equal(unauth.statusCode, 200);
  assert.ok(!unauth.body.includes(body.accessToken));
});

test('native pair rejects replay, expiry and loose body shapes', async (t) => {
  const start = new Date('2026-03-01T00:00:00.000Z');
  let current = start;
  const { app } = await setupApp(t, { now: () => current });
  const enrolled = (await enrollComputer(app)).json();

  const pairing = (await createPairing(app, enrolled.agentSecret)).json();
  const first = await nativePair(app, pairing.code);
  assert.equal(first.statusCode, 200);

  const replay = await nativePair(app, pairing.code, { deviceName: 'Second Phone' });
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error.code, 'PAIRING_UNAVAILABLE');
  assert.equal(headerValue(replay, 'set-cookie'), undefined);

  const expiredPairing = (await createPairing(app, enrolled.agentSecret)).json();
  current = new Date(Date.parse(expiredPairing.expiresAt) + 1000);
  const expired = await nativePair(app, expiredPairing.code);
  assert.equal(expired.statusCode, 400);
  assert.equal(expired.json().error.code, 'PAIRING_UNAVAILABLE');

  current = start;
  for (const payload of [
    { code: '1234567', deviceName: 'Phone', platform: 'ios' },
    { code: '123456789', deviceName: 'Phone', platform: 'ios' },
    { code: 'abcdefgh', deviceName: 'Phone', platform: 'ios' },
    { code: '12345678', deviceName: 'Phone', platform: 'android' },
    { code: '12345678', deviceName: 'Phone' },
    { code: '12345678', deviceName: '   ', platform: 'ios' },
    { code: '12345678', deviceName: 'Phone', platform: 'ios', appVersion: 'v'.repeat(65) },
    { code: '12345678', deviceName: 'Phone', platform: 'ios', installationId: 'i'.repeat(129) },
    { code: '12345678', deviceName: 'Phone', platform: 'ios', extra: true },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/api/app/pair', payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(res.json().error.code, 'INVALID_REQUEST');
  }

  // A rejected body must not consume the code.
  const fresh = (await createPairing(app, enrolled.agentSecret)).json();
  const badBody = await nativePair(app, fresh.code, { platform: 'android' });
  assert.equal(badBody.statusCode, 400);
  const ok = await nativePair(app, fresh.code);
  assert.equal(ok.statusCode, 200);
});

test('concurrent native pair of one code succeeds exactly once', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const pairing = (await createPairing(app, enrolled.agentSecret)).json();

  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      nativePair(app, pairing.code, { deviceName: `iPhone ${String(index)}` }),
    ),
  );
  const successes = responses.filter((res) => res.statusCode === 200);
  const failures = responses.filter((res) => res.statusCode !== 200);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 7);
  for (const failure of failures) {
    assert.equal(failure.statusCode, 400);
    assert.equal(failure.json().error.code, 'PAIRING_UNAVAILABLE');
    assert.equal(headerValue(failure, 'set-cookie'), undefined);
  }
  assert.ok(successes[0].json().accessToken.length >= 32);
});

/* -------------------------------------------------------------------------- */
/* Bearer REST surface                                                        */
/* -------------------------------------------------------------------------- */

test('bearer authenticates me/devices/reads and rejects missing or wrong tokens', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();

  for (const [method, url] of [
    ['GET', '/api/me'],
    ['GET', '/api/devices'],
    ['GET', '/api/computer'],
    ['GET', '/api/workspaces'],
    ['GET', '/api/sessions'],
    ['GET', '/api/events'],
    ['POST', '/api/realtime/ticket'],
    ['DELETE', '/api/devices/dev_missing'],
  ]) {
    const missing = await app.inject({ method, url });
    assert.equal(missing.statusCode, 401, `${method} ${url}`);
    assert.equal(missing.json().error.code, 'UNAUTHENTICATED', `${method} ${url}`);

    const wrong = await app.inject({
      method,
      url,
      headers: bearer('not-a-real-access-token'),
    });
    assert.equal(wrong.statusCode, 401, `${method} ${url}`);
    assert.ok(!wrong.body.includes('not-a-real-access-token'));

    const malformed = await app.inject({
      method,
      url,
      headers: { authorization: 'Bearer' },
    });
    assert.equal(malformed.statusCode, 401, `${method} ${url}`);
  }

  const device = await pairNativeDevice(app, enrolled.agentSecret);
  const auth = bearer(device.accessToken);

  const me = await app.inject({ method: 'GET', url: '/api/me', headers: auth });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().computer.id, enrolled.computerId);
  assert.equal(me.json().device.id, device.device.id);
  assert.equal(me.json().csrfToken, '');

  const devices = await app.inject({ method: 'GET', url: '/api/devices', headers: auth });
  assert.equal(devices.statusCode, 200);
  assert.deepEqual(
    devices.json().devices.map((item) => item.id),
    [device.device.id],
  );

  const computer = await app.inject({ method: 'GET', url: '/api/computer', headers: auth });
  assert.equal(computer.statusCode, 200);
  assert.equal(computer.json().id, enrolled.computerId);

  const workspaces = await app.inject({ method: 'GET', url: '/api/workspaces', headers: auth });
  assert.equal(workspaces.statusCode, 200);
  assert.deepEqual(workspaces.json(), { items: [], stale: true });

  const sessions = await app.inject({ method: 'GET', url: '/api/sessions', headers: auth });
  assert.equal(sessions.statusCode, 200);
  assert.deepEqual(sessions.json(), { items: [], stale: true });

  const events = await app.inject({ method: 'GET', url: '/api/events?after=0', headers: auth });
  assert.equal(events.statusCode, 200);
  assert.deepEqual(events.json(), { items: [] });

  // Ticket without Origin/CSRF.
  const ticket = await app.inject({
    method: 'POST',
    url: '/api/realtime/ticket',
    headers: auth,
  });
  assert.equal(ticket.statusCode, 200);
  assert.deepEqual(Object.keys(ticket.json()).sort(), ['expiresAt', 'ticket']);
});

test('bearer writes need no Origin/CSRF while cookie writes still do', async (t) => {
  const { app } = await setupApp(t);
  const enrolled = (await enrollComputer(app)).json();
  const native = await pairNativeDevice(app, enrolled.agentSecret);
  const web = await login(app);

  // Bearer write with no Origin/CSRF reaches the business rule (offline, not 403).
  const bearerWrite = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { ...bearer(native.accessToken), 'idempotency-key': 'k-native-sync' },
    payload: {},
  });
  assert.equal(bearerWrite.statusCode, 409);
  assert.equal(bearerWrite.json().error.code, 'COMPUTER_OFFLINE');

  // Bearer + session Cookie: the Cookie path wins, so Origin/CSRF still apply.
  const mixed = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: {
      cookie: web.cookieHeader,
      authorization: `Bearer ${native.accessToken}`,
      'idempotency-key': 'k-mixed',
    },
    payload: {},
  });
  assert.equal(mixed.statusCode, 403);
  assert.equal(mixed.json().error.code, 'FORBIDDEN_ORIGIN');

  const mixedNoCsrf = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: {
      cookie: web.cookieHeader,
      authorization: `Bearer ${native.accessToken}`,
      origin: ORIGIN,
      'idempotency-key': 'k-mixed-2',
    },
    payload: {},
  });
  assert.equal(mixedNoCsrf.statusCode, 403);
  assert.equal(mixedNoCsrf.json().error.code, 'CSRF_INVALID');

  // Plain Cookie write without Origin/CSRF is still rejected.
  const cookieNoOrigin = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { cookie: web.cookieHeader, 'idempotency-key': 'k-cookie' },
    payload: {},
  });
  assert.equal(cookieNoOrigin.statusCode, 403);
  assert.equal(cookieNoOrigin.json().error.code, 'FORBIDDEN_ORIGIN');

  const cookieNoCsrf = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { cookie: web.cookieHeader, origin: ORIGIN, 'idempotency-key': 'k-cookie-2' },
    payload: {},
  });
  assert.equal(cookieNoCsrf.statusCode, 403);
  assert.equal(cookieNoCsrf.json().error.code, 'CSRF_INVALID');

  // Invalid bearer is unauthenticated even on a write path.
  const badBearer = await app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { ...bearer('nope'), 'idempotency-key': 'k-bad' },
    payload: {},
  });
  assert.equal(badBearer.statusCode, 401);
});

test('bearer token expires and rejects a sub-30-day stored session', async (t) => {
  const start = new Date('2026-04-01T00:00:00.000Z');
  let current = start;
  const { app, config } = await setupApp(t, { now: () => current });
  const enrolled = (await enrollComputer(app)).json();
  const device = await pairNativeDevice(app, enrolled.agentSecret, 'Expiring Phone');
  const auth = bearer(device.accessToken);

  const ok = await app.inject({ method: 'GET', url: '/api/me', headers: auth });
  assert.equal(ok.statusCode, 200);

  current = new Date(Date.parse(device.expiresAt) + 60_000);
  const expired = await app.inject({ method: 'GET', url: '/api/me', headers: auth });
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.json().error.code, 'UNAUTHENTICATED');

  // Native sessions shorter than the 30-day floor are rejected even if the
  // expiry timestamp is still in the future.
  current = start;
  const second = await pairNativeDevice(app, enrolled.agentSecret, 'Short Phone');
  const db = new DatabaseSync(config.databasePath);
  try {
    const shortened = new Date(start.getTime() + 60_000).toISOString();
    db.prepare('UPDATE device_sessions SET expires_at = ? WHERE device_id = ?').run(
      shortened,
      second.device.id,
    );
  } finally {
    db.close();
  }
  const tooShort = await app.inject({
    method: 'GET',
    url: '/api/me',
    headers: bearer(second.accessToken),
  });
  assert.equal(tooShort.statusCode, 401);
  assert.equal(tooShort.json().error.code, 'UNAUTHENTICATED');
});

/* -------------------------------------------------------------------------- */
/* Realtime with a native bearer token + fake agent                           */
/* -------------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function http(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  const finalHeaders = { ...headers };
  if (body !== undefined) finalHeaders['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, headers: res.headers, json, text };
}

class BufferedWs {
  constructor(url, options = {}) {
    this.messages = [];
    this.waiters = [];
    this.closeWaiters = [];
    this.closed = false;
    this.closeInfo = null;
    this.unexpectedStatus = undefined;
    this.openSettled = false;
    this.socket = new WebSocket(url, options);

    this.opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.openSettled) {
          this.openSettled = true;
          reject(new Error('websocket open timeout'));
        }
      }, 3000);
      timer.unref?.();
      const finish = (fn) => {
        if (this.openSettled) return;
        this.openSettled = true;
        clearTimeout(timer);
        fn();
      };
      this.resolveOpen = () => finish(resolve);
      this.rejectOpen = (error) => finish(() => reject(error));
    });

    this.socket.on('open', () => this.resolveOpen());
    this.socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.messages.push(message);
      this.pump();
    });
    this.socket.on('close', (code, reason) => {
      this.closed = true;
      this.closeInfo = { code, reason: reason.toString() };
      this.rejectOpen(new Error(`websocket closed before open: ${code}`));
      for (const waiter of [...this.closeWaiters]) {
        this.closeWaiters.splice(this.closeWaiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(this.closeInfo);
      }
      this.rejectWaiters(new Error('websocket closed'));
    });
    this.socket.on('error', (error) => this.rejectOpen(error));
    this.socket.on('unexpected-response', (_request, response) => {
      this.unexpectedStatus = response.statusCode;
      response.resume();
      this.rejectOpen(new Error(`unexpected response: ${response.statusCode}`));
    });
  }

  pump() {
    for (const waiter of [...this.waiters]) {
      const found = this.messages.find((message) => waiter.predicate(message));
      if (found !== undefined) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  }

  waitFor(predicate, { timeout = 2500, label = 'message' } = {}) {
    const existing = this.messages.find((message) => predicate(message));
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.closed) return Promise.reject(new Error(`websocket closed before ${label}`));
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeout);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  waitClose(timeout = 2500) {
    if (this.closed) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.closeWaiters.splice(this.closeWaiters.indexOf(waiter), 1);
        reject(new Error('timeout waiting for websocket close'));
      }, timeout);
      waiter.timer.unref?.();
      this.closeWaiters.push(waiter);
    });
  }

  rejectWaiters(error) {
    for (const waiter of [...this.waiters]) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  send(payload) {
    this.socket.send(JSON.stringify(payload));
  }

  terminate() {
    try {
      this.socket.terminate();
    } catch {
      // Socket is already closed.
    }
  }
}

async function startRelay(t) {
  const { app, cleanup } = makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('relay address unavailable');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}`;
  t.after(async () => {
    await app.close().catch(() => undefined);
    cleanup();
  });
  return { app, baseUrl, wsUrl };
}

async function waitForSessions(baseUrl, token, count) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const res = await http(baseUrl, '/api/sessions', { headers: bearer(token) });
    if (res.status === 200 && res.json.items.length >= count) return res.json;
    await sleep(25);
  }
  throw new Error('sessions were not synced');
}

test('native bearer drives a real sync write, ticket and websocket, then revocation kills all', async (t) => {
  const { baseUrl, wsUrl } = await startRelay(t);

  const enrolled = await http(baseUrl, '/api/agents/enroll', {
    method: 'POST',
    headers: { 'x-enroll-token': ENROLL_TOKEN },
    body: {
      name: 'MacBook Pro',
      agentVersion: '0.1.0',
      dshVersion: '1.2.3',
      capabilities: ['sessions.read', 'commands.write'],
    },
  });
  assert.equal(enrolled.status, 200);
  const { computerId, agentSecret } = enrolled.json;

  const pairing = await http(baseUrl, '/api/agent/pairing-codes', {
    method: 'POST',
    headers: bearer(agentSecret),
  });
  assert.equal(pairing.status, 200);

  const paired = await http(baseUrl, '/api/app/pair', {
    method: 'POST',
    body: {
      code: pairing.json.code,
      deviceName: 'iPhone 17 Pro',
      platform: 'ios',
      appVersion: '1.0.0',
    },
  });
  assert.equal(paired.status, 200);
  const accessToken = paired.json.accessToken;
  const deviceId = paired.json.device.id;
  assert.ok(accessToken.length >= 32);

  // Real agent socket (unchanged agent path).
  const agent = new BufferedWs(
    `${wsUrl}/ws/agent?computerId=${encodeURIComponent(computerId)}`,
    { headers: bearer(agentSecret) },
  );
  t.after(() => agent.terminate());
  await agent.opened;
  agent.send({
    type: 'hello',
    agentVersion: '0.1.0',
    dshVersion: '1.2.3',
    protocolVersion: 1,
    capabilities: ['sessions.read', 'commands.write'],
  });
  const ack = await agent.waitFor((message) => message.type === 'hello.ack', {
    label: 'hello.ack',
  });
  assert.equal(ack.accepted, true);
  agent.send({
    type: 'state',
    computer: {
      id: computerId,
      name: 'MacBook Pro',
      status: 'online',
      agentVersion: '0.1.0',
      dsh: { status: 'ready', version: '1.2.3' },
    },
    workspaces: [{ id: 'ws_1', name: 'Workspace' }],
    sessions: [
      {
        id: 's1',
        title: 'Session One',
        workspace: { id: 'ws_1', name: 'Workspace' },
        status: 'idle',
        updatedAt: '2026-01-01T00:00:01.000Z',
        lastActivity: 'Ready',
        sequence: 3,
      },
    ],
  });
  await waitForSessions(baseUrl, accessToken, 1);

  // Bearer read.
  const sessions = await http(baseUrl, '/api/sessions', { headers: bearer(accessToken) });
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.items[0].id, 's1');

  // Bearer write: sync with no Origin/CSRF, real agent answers the RPC.
  const pendingRpc = agent.waitFor((message) => message.type === 'rpc', { label: 'sync rpc' });
  const sync = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: { ...bearer(accessToken), 'idempotency-key': 'k-native-ws-sync' },
    body: {},
  });
  assert.equal(sync.status, 202);
  assert.equal(sync.json.action, 'snapshot');
  const rpc = await pendingRpc;
  assert.equal(rpc.action, 'snapshot');
  agent.send({
    type: 'rpc.result',
    requestId: rpc.requestId,
    commandId: rpc.commandId,
    ok: true,
    result: {},
  });

  const commandDeadline = Date.now() + 2500;
  let commandState;
  while (Date.now() < commandDeadline) {
    const read = await http(baseUrl, `/api/commands/${rpc.commandId}`, {
      headers: bearer(accessToken),
    });
    assert.equal(read.status, 200);
    commandState = read.json.state;
    if (commandState === 'applied') break;
    await sleep(25);
  }
  assert.equal(commandState, 'applied');

  // Bearer ticket (no Origin/CSRF) opens a real mobile websocket.
  const ticketRes = await http(baseUrl, '/api/realtime/ticket', {
    method: 'POST',
    headers: bearer(accessToken),
  });
  assert.equal(ticketRes.status, 200);
  const ticket = ticketRes.json.ticket;
  const mobile = new BufferedWs(`${wsUrl}/ws/mobile?ticket=${encodeURIComponent(ticket)}`);
  t.after(() => mobile.terminate());
  await mobile.opened;
  await mobile.waitFor((message) => message.type === 'snapshot', { label: 'snapshot' });
  await mobile.waitFor((message) => message.type === 'sync.state', { label: 'sync.state' });

  // A fresh ticket issued right before revocation is still accepted at issue time.
  const revoke = await http(baseUrl, `/api/devices/${deviceId}`, {
    method: 'DELETE',
    headers: bearer(accessToken),
  });
  assert.equal(revoke.status, 200);
  assert.deepEqual(revoke.json, { ok: true });
  assert.equal(revoke.headers.get('set-cookie'), null);

  // REST with the revoked token is 401.
  for (const [method, path, body] of [
    ['GET', '/api/me', undefined],
    ['GET', '/api/devices', undefined],
    ['GET', '/api/sessions', undefined],
    ['POST', '/api/realtime/ticket', undefined],
    ['POST', '/api/sync', {}],
    ['DELETE', `/api/devices/${deviceId}`, undefined],
  ]) {
    const res = await http(baseUrl, path, {
      method,
      headers: { ...bearer(accessToken), 'idempotency-key': 'k-after-revoke' },
      ...(body !== undefined ? { body } : {}),
    });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.json.error.code, 'UNAUTHENTICATED', `${method} ${path}`);
    assert.ok(!res.text.includes(accessToken));
  }

  // The live websocket bound to the revoked device is closed.
  const mobileClose = await mobile.waitClose();
  assert.equal(mobileClose.code, 4003);

  // Opening a websocket with the existing ticket now fails too.
  const replay = new BufferedWs(`${wsUrl}/ws/mobile?ticket=${encodeURIComponent(ticket)}`);
  t.after(() => replay.terminate());
  await assert.rejects(replay.opened);
  assert.equal(replay.unexpectedStatus, 401);
});
