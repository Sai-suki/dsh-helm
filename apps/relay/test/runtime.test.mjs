import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { ENROLL_TOKEN, ORIGIN, makeApp, parseSetCookie } from './helpers.mjs';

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

function removeFrom(list, item) {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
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
      this.flushClose();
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
        removeFrom(this.waiters, waiter);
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
        removeFrom(this.waiters, waiter);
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
        removeFrom(this.closeWaiters, waiter);
        reject(new Error('timeout waiting for websocket close'));
      }, timeout);
      waiter.timer.unref?.();
      this.closeWaiters.push(waiter);
    });
  }

  flushClose() {
    for (const waiter of [...this.closeWaiters]) {
      removeFrom(this.closeWaiters, waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(this.closeInfo);
    }
  }

  rejectWaiters(error) {
    for (const waiter of [...this.waiters]) {
      removeFrom(this.waiters, waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  send(payload) {
    this.socket.send(JSON.stringify(payload));
  }

  close(code = 1000, reason = 'test') {
    if (this.closed) return;
    try {
      this.socket.close(code, reason);
    } catch {
      // Socket is already closed.
    }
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

async function pairDevice(baseUrl) {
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

  const pairing = await http(baseUrl, '/api/agent/pairing-codes', {
    method: 'POST',
    headers: { authorization: `Bearer ${enrolled.json.agentSecret}` },
  });
  assert.equal(pairing.status, 200);

  const redeemed = await http(baseUrl, '/api/pairing/redeem', {
    method: 'POST',
    headers: { origin: ORIGIN },
    body: { code: pairing.json.code, deviceName: 'iPhone' },
  });
  assert.equal(redeemed.status, 200);

  const rawCookie =
    typeof redeemed.headers.getSetCookie === 'function'
      ? redeemed.headers.getSetCookie()[0]
      : redeemed.headers.get('set-cookie');
  assert.ok(rawCookie);
  const cookie = parseSetCookie({ headers: { 'set-cookie': rawCookie } });
  return {
    computerId: enrolled.json.computerId,
    agentSecret: enrolled.json.agentSecret,
    deviceId: redeemed.json.device.id,
    csrfToken: redeemed.json.csrfToken,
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

function makeState(computerId) {
  return {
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
      {
        id: 's2',
        title: 'Session Two',
        workspace: { id: 'ws_1', name: 'Workspace' },
        status: 'waiting_input',
        updatedAt: '2026-01-01T00:00:02.000Z',
        lastActivity: 'Waiting',
        sequence: 5,
      },
    ],
  };
}

async function connectAgent(t, wsUrl, auth) {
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
    capabilities: ['sessions.read', 'commands.write'],
  });
  const ack = await agent.waitFor((message) => message.type === 'hello.ack', {
    label: 'hello.ack',
  });
  assert.equal(ack.accepted, true);
  agent.send(makeState(auth.computerId));
  return agent;
}

async function issueTicket(baseUrl, auth) {
  const res = await http(baseUrl, '/api/realtime/ticket', {
    method: 'POST',
    headers: writeHeaders(auth),
  });
  assert.equal(res.status, 200);
  return res.json.ticket;
}

async function connectMobile(t, wsUrl, baseUrl, auth) {
  const ticket = await issueTicket(baseUrl, auth);
  const mobile = new BufferedWs(`${wsUrl}/ws/mobile?ticket=${encodeURIComponent(ticket)}`);
  t.after(() => mobile.terminate());
  await mobile.opened;
  const snapshot = await mobile.waitFor((message) => message.type === 'snapshot', {
    label: 'snapshot',
  });
  return { mobile, ticket, snapshot };
}

async function waitForSessionCount(baseUrl, auth, count) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const res = await http(baseUrl, '/api/sessions', {
      headers: { cookie: auth.cookieHeader },
    });
    if (res.status === 200 && res.json.items.length >= count) return res.json;
    await sleep(25);
  }
  throw new Error('sessions were not synced');
}

async function setupScenario(t) {
  const relay = await startRelay(t);
  const auth = await pairDevice(relay.baseUrl);
  const agent = await connectAgent(t, relay.wsUrl, auth);
  await waitForSessionCount(relay.baseUrl, auth, 2);
  const mobileConnection = await connectMobile(t, relay.wsUrl, relay.baseUrl, auth);
  await mobileConnection.mobile.waitFor(
    (message) => message.type === 'sync.state' && message.state === 'synced',
    { label: 'synced state' },
  );
  return { ...relay, auth, agent, ...mobileConnection };
}

function sessionDetail(sessionId, sequence, options = {}) {
  const isFirst = sessionId === 's1';
  const summary = {
    id: sessionId,
    title: isFirst ? 'Session One' : 'Session Two',
    workspace: { id: 'ws_1', name: 'Workspace' },
    status: options.status ?? 'idle',
    updatedAt: isFirst ? '2026-01-01T00:00:01.000Z' : '2026-01-01T00:00:02.000Z',
    lastActivity: isFirst ? 'Ready' : 'Waiting',
    sequence,
  };
  return {
    summary,
    messages: [],
    ...(options.activeRun !== undefined ? { activeRun: options.activeRun } : {}),
    ...(options.pendingQuestions !== undefined
      ? { pendingQuestions: options.pendingQuestions }
      : {}),
    sequence,
  };
}

async function emitDetail(agent, mobile, sessionId, sequence, detail) {
  agent.send({
    type: 'event',
    sessionId,
    sequence,
    event: { type: 'session.updated', detail },
  });
  await mobile.waitFor(
    (message) =>
      message.type === 'session.event' &&
      message.sessionId === sessionId &&
      message.sequence === sequence,
    { label: `session event ${sessionId}#${sequence}` },
  );
}

function completeRpc(agent, rpc, result = { ok: true }) {
  agent.send({
    type: 'rpc.result',
    requestId: rpc.requestId,
    commandId: rpc.commandId,
    ok: true,
    result,
  });
}

test('real websocket handshake, state sync and mobile snapshot', async (t) => {
  const { baseUrl, auth, snapshot, mobile } = await setupScenario(t);

  assert.equal(snapshot.computer.id, auth.computerId);
  assert.equal(snapshot.computer.status, 'online');
  assert.equal(snapshot.computer.dsh.status, 'ready');
  assert.equal(snapshot.computer.dsh.version, '1.2.3');
  assert.deepEqual(
    snapshot.sessions.map((session) => session.id).sort(),
    ['s1', 's2'],
  );

  const workspaces = await http(baseUrl, '/api/workspaces', {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(workspaces.status, 200);
  assert.equal(workspaces.json.items.length, 1);
  assert.equal(workspaces.json.stale, false);

  const sessions = await http(baseUrl, '/api/sessions', {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.items.length, 2);
  assert.equal(sessions.json.stale, false);
  assert.equal(
    mobile.messages.some((message) => message.type === 'sync.state' && message.state === 'synced'),
    true,
  );
});

test('mobile sync write forwards RPC and applies the agent result', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);

  const badCsrf = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, {
      'idempotency-key': 'bad-csrf',
      'x-csrf-token': 'wrong-token',
    }),
    body: {},
  });
  assert.equal(badCsrf.status, 403);
  assert.equal(badCsrf.json.error.code, 'CSRF_INVALID');

  const res = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-flow-1' }),
    body: {},
  });
  assert.equal(res.status, 202);
  const command = res.json;
  assert.equal(command.action, 'snapshot');
  assert.ok(['queued', 'delivered'].includes(command.state));

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'snapshot rpc' },
  );
  assert.equal(rpc.action, 'snapshot');
  assert.deepEqual(rpc.payload, {});

  completeRpc(agent, rpc, { snapshot: true });
  const updated = await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'applied',
    { label: 'applied command update' },
  );
  assert.equal(updated.command.state, 'applied');

  const fetched = await http(baseUrl, `/api/commands/${command.id}`, {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.state, 'applied');
});

test('create workspace forwards path/title and persists returned workspace id', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);

  const res = await http(baseUrl, '/api/workspaces', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'workspace-key-1' }),
    body: {
      path: '/Users/demo/Projects/新产品',
      title: '新产品',
    },
  });
  assert.equal(res.status, 202);
  const command = res.json;
  assert.equal(command.action, 'create_workspace');

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'create workspace rpc' },
  );
  assert.equal(rpc.action, 'create_workspace');
  assert.deepEqual(rpc.payload, {
    path: '/Users/demo/Projects/新产品',
    title: '新产品',
  });

  completeRpc(agent, rpc, {
    action: 'create_workspace',
    workspaceId: 'ws-created',
    acceptedAt: '2026-01-01T00:00:00.000Z',
  });
  const updated = await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'applied',
    { label: 'workspace command applied' },
  );
  assert.equal(updated.command.targetId, 'ws-created');
  assert.equal(updated.command.result.workspaceId, 'ws-created');

  const rejected = await http(baseUrl, '/api/workspaces', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'workspace-key-2' }),
    body: { path: '', title: '无效' },
  });
  assert.equal(rejected.status, 400);
});

test('message write forwards the exact rpc payload and persists applied state', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);
  await emitDetail(agent, mobile, 's1', 3, sessionDetail('s1', 3));

  const res = await http(baseUrl, '/api/sessions/s1/messages', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'msg-key-1' }),
    body: {
      clientMessageId: 'msg-1',
      text: 'hello world',
      mode: 'followup',
      expectedSequence: 3,
    },
  });
  assert.equal(res.status, 202);
  const command = res.json;
  assert.equal(command.action, 'send_message');
  assert.equal(command.sessionId, 's1');
  assert.equal(command.clientMessageId, 'msg-1');

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'send_message rpc' },
  );
  assert.equal(rpc.action, 'send_message');
  assert.deepEqual(rpc.payload, {
    sessionId: 's1',
    clientMessageId: 'msg-1',
    text: 'hello world',
    mode: 'followup',
    expectedSequence: 3,
  });

  completeRpc(agent, rpc, { sequence: 4 });
  await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'applied',
    { label: 'applied message command' },
  );
  const fetched = await http(baseUrl, `/api/commands/${command.id}`, {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(fetched.json.state, 'applied');
});

test('same idempotency key retries return the same command without duplicate RPC', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);

  const first = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-idem' }),
    body: {},
  });
  assert.equal(first.status, 202);
  const command = first.json;

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'initial idempotent rpc' },
  );

  const retryPending = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-idem' }),
    body: {},
  });
  assert.equal(retryPending.status, 202);
  assert.equal(retryPending.json.id, command.id);
  await sleep(80);
  assert.equal(
    agent.messages.filter((message) => message.type === 'rpc' && message.commandId === command.id)
      .length,
    1,
  );

  completeRpc(agent, rpc, { ok: true });
  await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'applied',
    { label: 'applied idempotent command' },
  );

  const retryApplied = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-idem' }),
    body: {},
  });
  assert.equal(retryApplied.status, 202);
  assert.equal(retryApplied.json.id, command.id);
  assert.equal(retryApplied.json.state, 'applied');
  await sleep(50);
  assert.equal(
    agent.messages.filter((message) => message.type === 'rpc' && message.commandId === command.id)
      .length,
    1,
  );
});

test('agent disconnect marks unfinished command uncertain and rejects further writes', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);

  const res = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-drop' }),
    body: {},
  });
  assert.equal(res.status, 202);
  const command = res.json;
  await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'rpc before disconnect' },
  );

  agent.close(1000, 'test-disconnect');

  const uncertain = await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'uncertain',
    { label: 'uncertain command update' },
  );
  assert.equal(uncertain.command.state, 'uncertain');

  const offline = await mobile.waitFor(
    (message) => message.type === 'computer.updated' && message.computer.status === 'offline',
    { label: 'offline computer update' },
  );
  assert.equal(offline.computer.status, 'offline');

  await mobile.waitFor(
    (message) => message.type === 'sync.state' && message.state === 'stale',
    { label: 'stale sync state' },
  );

  const fetched = await http(baseUrl, `/api/commands/${command.id}`, {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(fetched.json.state, 'uncertain');

  const rejected = await http(baseUrl, '/api/sync', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'sync-offline' }),
    body: {},
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.error.code, 'COMPUTER_OFFLINE');
  assert.equal(rejected.json.error.retryable, true);
});

test('stale session sequence returns 409 SESSION_CHANGED with latest detail', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);
  await emitDetail(agent, mobile, 's1', 3, sessionDetail('s1', 3));

  const conflict = await http(baseUrl, '/api/sessions/s1/messages', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'msg-stale' }),
    body: {
      clientMessageId: 'msg-stale',
      text: 'should conflict',
      mode: 'followup',
      expectedSequence: 2,
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'SESSION_CHANGED');
  assert.equal(conflict.json.error.retryable, false);
  assert.equal(conflict.json.error.details.latest.sequence, 3);

  await sleep(50);
  assert.equal(agent.messages.filter((message) => message.type === 'rpc').length, 0);
});

test('question answers forward payload and stale question version returns 409', async (t) => {
  const { baseUrl, auth, agent, mobile } = await setupScenario(t);
  const detail = sessionDetail('s2', 5, {
    status: 'waiting_input',
    activeRun: {
      id: 'run-1',
      sessionId: 's2',
      status: 'waiting_input',
      startedAt: '2026-01-01T00:00:02.000Z',
      updatedAt: '2026-01-01T00:00:02.000Z',
    },
    pendingQuestions: [
      {
        id: 'q-1',
        header: 'Choose',
        prompt: 'Pick one',
        multiple: false,
        allowText: true,
        options: [
          { id: 'opt-1', label: 'One' },
          { id: 'opt-2', label: 'Two' },
        ],
        version: 2,
      },
    ],
  });
  await emitDetail(agent, mobile, 's2', 5, detail);

  const stale = await http(baseUrl, '/api/runs/run-1/answers', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'ans-stale' }),
    body: {
      sessionId: 's2',
      questionVersion: 1,
      answers: [{ questionId: 'q-1', optionIds: ['opt-1'] }],
    },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'QUESTIONS_CHANGED');
  assert.equal(stale.json.error.details.latest.sequence, 5);

  const answers = [{ questionId: 'q-1', optionIds: ['opt-1'], text: 'extra detail' }];
  const res = await http(baseUrl, '/api/runs/run-1/answers', {
    method: 'POST',
    headers: writeHeaders(auth, { 'idempotency-key': 'ans-1' }),
    body: {
      sessionId: 's2',
      questionVersion: 2,
      answers,
    },
  });
  assert.equal(res.status, 202);
  const command = res.json;
  assert.equal(command.action, 'answer_questions');
  assert.equal(command.sessionId, 's2');

  const rpc = await agent.waitFor(
    (message) => message.type === 'rpc' && message.commandId === command.id,
    { label: 'answer rpc' },
  );
  assert.equal(rpc.action, 'answer_questions');
  assert.deepEqual(rpc.payload, {
    runId: 'run-1',
    sessionId: 's2',
    questionVersion: 2,
    answers,
  });

  completeRpc(agent, rpc, { sequence: 6 });
  await mobile.waitFor(
    (message) =>
      message.type === 'command.updated' &&
      message.command.id === command.id &&
      message.command.state === 'applied',
    { label: 'applied answer command' },
  );
  const fetched = await http(baseUrl, `/api/commands/${command.id}`, {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(fetched.json.state, 'applied');
});

test('ticket replay fails and device revocation disconnects mobile and invalidates session', async (t) => {
  const { baseUrl, wsUrl, auth, mobile, ticket } = await setupScenario(t);

  const replay = new BufferedWs(`${wsUrl}/ws/mobile?ticket=${encodeURIComponent(ticket)}`);
  t.after(() => replay.terminate());
  await assert.rejects(replay.opened);
  assert.equal(replay.unexpectedStatus, 401);

  const revoke = await http(baseUrl, `/api/devices/${auth.deviceId}`, {
    method: 'DELETE',
    headers: writeHeaders(auth),
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.ok, true);

  const closeInfo = await mobile.waitClose();
  assert.equal(closeInfo.code, 4003);

  const me = await http(baseUrl, '/api/me', {
    headers: { cookie: auth.cookieHeader },
  });
  assert.equal(me.status, 401);
  assert.equal(me.json.error.code, 'UNAUTHENTICATED');

  const ticketAfterRevoke = await http(baseUrl, '/api/realtime/ticket', {
    method: 'POST',
    headers: writeHeaders(auth),
  });
  assert.equal(ticketAfterRevoke.status, 401);
  assert.equal(ticketAfterRevoke.json.error.code, 'UNAUTHENTICATED');
});

test('agent websocket rejects invalid bearer credentials', async (t) => {
  const { baseUrl, wsUrl } = await startRelay(t);
  const enrolled = await http(baseUrl, '/api/agents/enroll', {
    method: 'POST',
    headers: { 'x-enroll-token': ENROLL_TOKEN },
    body: {
      name: 'MacBook Pro',
      agentVersion: '0.1.0',
      dshVersion: '1.2.3',
      capabilities: [],
    },
  });
  assert.equal(enrolled.status, 200);

  const bad = new BufferedWs(
    `${wsUrl}/ws/agent?computerId=${encodeURIComponent(enrolled.json.computerId)}`,
    { headers: { Authorization: 'Bearer wrong-secret' } },
  );
  t.after(() => bad.terminate());
  await assert.rejects(bad.opened);
  assert.equal(bad.unexpectedStatus, 401);
});
