import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { openRelayDatabase } from '../dist/db.js';
import { ENROLL_TOKEN, ORIGIN, makeApp, parseSetCookie } from './helpers.mjs';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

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
    this.socket = new WebSocket(url, options);
    this.opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), 3000);
      timer.unref?.();
      this.socket.on('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    this.socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        const found = this.messages.find(waiter.predicate);
        if (found === undefined) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    });
  }

  waitFor(predicate, { timeout = 2500, label = 'message' } = {}) {
    const existing = this.messages.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: undefined };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeout);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  send(payload) {
    this.socket.send(JSON.stringify(payload));
  }

  terminate() {
    try {
      this.socket.terminate();
    } catch {
      // already closed
    }
  }
}

async function startRelay(t, options = {}) {
  const { app, cleanup } = makeApp(options);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}`;
  t.after(async () => {
    await app.close().catch(() => undefined);
    cleanup();
  });
  return { app, baseUrl, wsUrl };
}

async function enrollAndPair(baseUrl) {
  const enrolled = await http(baseUrl, '/api/agents/enroll', {
    method: 'POST',
    headers: { 'x-enroll-token': ENROLL_TOKEN },
    body: {
      name: 'MacBook Pro',
      agentVersion: '0.1.0',
      dshVersion: '1.2.3',
      capabilities: ['sessions.read', 'message.send', 'questions.answer'],
    },
  });
  assert.equal(enrolled.status, 200);
  const pairing = await http(baseUrl, '/api/agent/pairing-codes', {
    method: 'POST',
    headers: { authorization: `Bearer ${enrolled.json.agentSecret}` },
  });
  const redeemed = await http(baseUrl, '/api/pairing/redeem', {
    method: 'POST',
    headers: { origin: ORIGIN },
    body: { code: pairing.json.code, deviceName: 'iPhone' },
  });
  assert.equal(redeemed.status, 200);
  const setCookie = redeemed.headers.getSetCookie().at(0);
  const cookie = parseSetCookie({ headers: { 'set-cookie': setCookie } });
  return {
    computerId: enrolled.json.computerId,
    agentSecret: enrolled.json.agentSecret,
    csrfToken: redeemed.json.csrfToken,
    cookieHeader: `${cookie.name}=${cookie.value}`,
    deviceId: redeemed.json.device.id,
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

const STATE = {
  type: 'state',
  computer: {
    id: 'placeholder',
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
      status: 'running',
      updatedAt: '2026-01-01T00:00:01.000Z',
      lastActivity: 'Running',
      sequence: 3,
    },
  ],
};

async function setupScenario(t, hello = {}) {
  const relay = await startRelay(t);
  const auth = await enrollAndPair(relay.baseUrl);

  const agent = new BufferedWs(
    `${relay.wsUrl}/ws/agent?computerId=${encodeURIComponent(auth.computerId)}`,
    { headers: { Authorization: `Bearer ${auth.agentSecret}` } },
  );
  t.after(() => agent.terminate());
  await agent.opened;
  agent.send({
    type: 'hello',
    agentVersion: '0.1.0',
    dshVersion: '1.2.3',
    protocolVersion: 1,
    capabilities: ['sessions.read', 'message.send', 'questions.answer'],
    ...hello,
  });
  const ack = await agent.waitFor((message) => message.type === 'hello.ack', {
    label: 'hello.ack',
  });
  assert.equal(ack.accepted, true);
  agent.send({ ...STATE, computer: { ...STATE.computer, id: auth.computerId } });

  // Wait until the state has been persisted.
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const sessions = await http(relay.baseUrl, '/api/sessions', {
      headers: { cookie: auth.cookieHeader },
    });
    if (sessions.status === 200 && sessions.json.items.length === 1) break;
    await sleep(20);
  }

  return { ...relay, auth, agent };
}

async function waitForCommand(baseUrl, auth, id, predicate, label = 'command') {
  const deadline = Date.now() + 2500;
  let last;
  while (Date.now() < deadline) {
    last = await http(baseUrl, `/api/commands/${id}`, {
      headers: { cookie: auth.cookieHeader },
    });
    if (last.status === 200 && predicate(last.json)) return last.json;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last?.json)}`);
}

test('applied command persists the scrubbed driver result and exposes it on GET /api/commands/:id', async (t) => {
  const { baseUrl, auth, agent } = await setupScenario(t);

  const res = await http(baseUrl, '/api/sessions', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'create-result-1' }),
    body: { workspaceId: 'ws_1', prompt: 'hello' },
  });
  assert.equal(res.status, 202);
  const command = res.json;

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'create_session rpc' },
  );
  agent.send({
    type: 'rpc.result',
    requestId: rpc.requestId,
    commandId: command.id,
    ok: true,
    result: {
      action: 'create_session',
      sessionId: 's-new',
      runId: 'r-1',
      acceptedAt: '2026-01-01T00:00:05.000Z',
      // Credential-looking keys must never be persisted or echoed back.
      accessToken: 'leak-me',
      nested: { refresh_token: 'leak-me-too', ok: true },
    },
  });

  const applied = await waitForCommand(
    baseUrl,
    auth,
    command.id,
    (value) => value.state === 'applied',
    'applied create_session',
  );
  assert.equal(applied.sessionId, 's-new');
  assert.equal(applied.targetId, 'ws_1');
  assert.deepEqual(applied.result, {
    action: 'create_session',
    sessionId: 's-new',
    runId: 'r-1',
    acceptedAt: '2026-01-01T00:00:05.000Z',
    nested: { ok: true },
  });
  assert.ok(!JSON.stringify(applied).includes('leak-me'));

  // Retrying the same Idempotency-Key returns the same command with the same
  // persisted result and does not dispatch a second RPC.
  const rpcCountBefore = agent.messages.filter((message) => message.type === 'rpc').length;
  const retry = await http(baseUrl, '/api/sessions', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'create-result-1' }),
    body: { workspaceId: 'ws_1', prompt: 'hello' },
  });
  assert.equal(retry.status, 202);
  assert.equal(retry.json.id, command.id);
  assert.deepEqual(retry.json.result, applied.result);
  assert.equal(
    agent.messages.filter((message) => message.type === 'rpc').length,
    rpcCountBefore,
  );
});

test('command result is queryable after a relay restart', async (t) => {
  const { app, cleanup } = makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}`;
  const auth = await enrollAndPair(baseUrl);

  const agent = new BufferedWs(
    `${wsUrl}/ws/agent?computerId=${encodeURIComponent(auth.computerId)}`,
    { headers: { Authorization: `Bearer ${auth.agentSecret}` } },
  );
  t.after(() => agent.terminate());
  await agent.opened;
  agent.send({
    type: 'hello',
    agentVersion: '0.1.0',
    dshVersion: '1.2.3',
    protocolVersion: 1,
    capabilities: ['sessions.read'],
  });
  await agent.waitFor((message) => message.type === 'hello.ack', { label: 'hello.ack' });

  const res = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'restart-result-1' }),
    body: {},
  });
  assert.equal(res.status, 202);
  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === res.json.id,
    { label: 'sync rpc' },
  );
  agent.send({
    type: 'rpc.result',
    requestId: rpc.requestId,
    commandId: res.json.id,
    ok: true,
    result: { sessionId: 's-after-restart', runId: 'r-2' },
  });
  await waitForCommand(baseUrl, auth, res.json.id, (value) => value.state === 'applied');

  // Close the relay (including its DB), then reopen the same DB in a new app.
  await app.close();
  const { config } = makeApp();
  t.after(cleanup);
  const { createRelayApp } = await import('../dist/index.js');
  const previousDbPath = app.services.config.databasePath;
  const reopened = createRelayApp({
    config: { ...app.services.config, databasePath: previousDbPath },
    logger: false,
  });
  t.after(async () => {
    await reopened.close().catch(() => undefined);
  });

  const fetched = await reopened.inject({
    method: 'GET',
    url: `/api/commands/${res.json.id}`,
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().state, 'applied');
  assert.deepEqual(fetched.json().result, { sessionId: 's-after-restart', runId: 'r-2' });
  assert.equal(fetched.json().sessionId, 's-after-restart');
  void config;
});

test('unsupportedCapabilities from hello are persisted, removed from capabilities and exposed via /api/me', async (t) => {
  const { baseUrl, auth } = await setupScenario(t, {
    capabilities: ['sessions.read', 'message.send', 'questions.answer', 'session.create'],
    unsupportedCapabilities: ['questions.answer', 'session.delete'],
  });

  const me = await http(baseUrl, '/api/me', {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.capabilities, ['sessions.read', 'message.send', 'session.create']);
  assert.deepEqual(me.json.unsupportedCapabilities.sort(), ['questions.answer', 'session.delete']);

});

test('hello without unsupportedCapabilities defaults to an empty list (old agent compatible)', async (t) => {
  const { baseUrl, auth } = await setupScenario(t, { unsupportedCapabilities: undefined });
  const me = await http(baseUrl, '/api/me', {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.unsupportedCapabilities, []);
  assert.deepEqual(me.json.capabilities, ['sessions.read', 'message.send', 'questions.answer']);
});

test('unsupportedCapabilities override stale capabilities and survive relay restart', async (t) => {
  const relay = await startRelay(t);
  const auth = await enrollAndPair(relay.baseUrl);
  const agent = new BufferedWs(
    `${relay.wsUrl}/ws/agent?computerId=${encodeURIComponent(auth.computerId)}`,
    { headers: { Authorization: `Bearer ${auth.agentSecret}` } },
  );
  t.after(() => agent.terminate());
  await agent.opened;
  agent.send({
    type: 'hello',
    agentVersion: '0.1.0',
    dshVersion: '1.2.3',
    protocolVersion: 1,
    capabilities: ['sessions.read', 'questions.answer'],
    unsupportedCapabilities: ['questions.answer'],
  });
  await agent.waitFor((message) => message.type === 'hello.ack', { label: 'hello.ack' });

  const me1 = await http(relay.baseUrl, '/api/me', { headers: { cookie: auth.cookieHeader } });
  assert.deepEqual(me1.json.capabilities, ['sessions.read']);
  assert.deepEqual(me1.json.unsupportedCapabilities, ['questions.answer']);

  // Reopen the same SQLite file in a fresh app instance.
  const { createRelayApp } = await import('../dist/index.js');
  const reopened = createRelayApp({
    config: { ...relay.app.services.config, databasePath: relay.app.services.config.databasePath },
    logger: false,
  });
  t.after(async () => {
    await reopened.close().catch(() => undefined);
  });
  const me2 = await reopened.inject({
    method: 'GET',
    url: '/api/me',
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(me2.statusCode, 200);
  assert.deepEqual(me2.json().capabilities, ['sessions.read']);
  assert.deepEqual(me2.json().unsupportedCapabilities, ['questions.answer']);
});

test('old SQLite database from pre-005 migrations upgrades smoothly and keeps data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Build a database that only has migrations 001..004, then add one row.
  const oldMigrations = join(dir, 'migrations');
  mkdirSync(oldMigrations, { recursive: true });
  for (const file of readdirSync(MIGRATIONS_DIR).sort()) {
    if (file <= '004_native_sessions.sql') {
      copyFileSync(join(MIGRATIONS_DIR, file), join(oldMigrations, file));
    }
  }
  const dbPath = join(dir, 'relay.sqlite');
  const legacy = openRelayDatabase(dbPath, oldMigrations);
  legacy.run(
    `INSERT INTO computers (id, name, agent_secret_hash, agent_version, dsh_version, capabilities_json, status, dsh_status, created_at, updated_at)
     VALUES ('cmp_old', 'Old Mac', 'hash', '0.1.0', '1.0.0', '["sessions.read"]', 'offline', 'unavailable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  legacy.run(
    `INSERT INTO commands (id, computer_id, action, client_message_id, state, payload_json, created_at, updated_at)
     VALUES ('cmd_old', 'cmp_old', 'snapshot', 'k', 'applied', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  legacy.close();

  // Reopen with the full migrations directory; 005..007 must apply cleanly and
  // existing rows must receive safe defaults.
  const upgraded = openRelayDatabase(dbPath, MIGRATIONS_DIR);
  const computer = upgraded.get('SELECT * FROM computers WHERE id = ?', 'cmp_old');
  assert.equal(computer.name, 'Old Mac');
  assert.equal(computer.unsupported_capabilities_json, '[]');
  const command = upgraded.get('SELECT * FROM commands WHERE id = ?', 'cmd_old');
  assert.equal(command.state, 'applied');
  assert.equal(command.result_json, null);
  const tables = upgraded
    .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'refresh_tokens'")
    .map((row) => row.name);
  assert.deepEqual(tables, ['refresh_tokens']);
  const applied = upgraded
    .all('SELECT name FROM schema_migrations ORDER BY name')
    .map((row) => row.name);
  assert.equal(applied.includes('005_command_results.sql'), true);
  assert.equal(applied.includes('006_unsupported_capabilities.sql'), true);
  assert.equal(applied.includes('007_refresh_tokens.sql'), true);

  // Migrations are idempotent on a second open.
  upgraded.close();
  const again = openRelayDatabase(dbPath, MIGRATIONS_DIR);
  assert.equal(again.all('SELECT name FROM schema_migrations').length >= 7, true);
  again.close();
});

test('migration files are self-consistent with the repository expectations', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-migrate-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openRelayDatabase(join(dir, 'fresh.sqlite'));
  t.after(() => db.close());

  const commandColumns = db.all('PRAGMA table_info(commands)').map((row) => row.name);
  assert.ok(commandColumns.includes('result_json'));
  const computerColumns = db.all('PRAGMA table_info(computers)').map((row) => row.name);
  assert.ok(computerColumns.includes('unsupported_capabilities_json'));
  const refreshColumns = db.all('PRAGMA table_info(refresh_tokens)').map((row) => row.name);
  for (const column of [
    'id',
    'family_id',
    'device_id',
    'session_id',
    'token_hash',
    'created_at',
    'expires_at',
    'used_at',
    'replaced_by_id',
    'revoked_at',
    'replay_detected_at',
  ]) {
    assert.ok(refreshColumns.includes(column), column);
  }
});
