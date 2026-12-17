import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createRelayApp, loadConfig } from '../../relay/dist/index.js';
import { AgentDaemon } from '../dist/daemon.js';
import { FakeDshDriver } from '../dist/fake-driver.js';
import { MemoryCommandResultStore } from '../dist/command-store.js';

const ENROLL_TOKEN = 'e2e-enroll-token-9c4a2f';
const ORIGIN = 'http://localhost:8787';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, { timeout = 5000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  const suffix = lastError === undefined ? '' : `: ${lastError.message}`;
  throw new Error(`timeout waiting for ${label}${suffix}`);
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

function parseSessionCookie(res) {
  const raw =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()[0]
      : res.headers.get('set-cookie');
  assert.ok(raw, 'pairing redeem must set a session cookie');
  const pair = raw.split(';')[0];
  const index = pair.indexOf('=');
  assert.ok(index > 0, 'session cookie must be name=value');
  return { name: pair.slice(0, index), value: pair.slice(index + 1) };
}

class MobileClient {
  constructor(url) {
    this.messages = [];
    this.waiters = [];
    this.closed = false;
    this.socket = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mobile websocket open timeout')), 4000);
      timer.unref?.();
      const settle = (fn) => {
        clearTimeout(timer);
        fn();
      };
      this.socket.on('open', () => settle(resolve));
      this.socket.on('error', (error) => settle(() => reject(error)));
      this.socket.on('unexpected-response', (_req, res) => {
        res.resume();
        settle(() => reject(new Error(`mobile websocket rejected: ${res.statusCode}`)));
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
      this.pump();
    });
    this.socket.on('close', () => {
      this.closed = true;
      this.rejectWaiters(new Error('mobile websocket closed'));
    });
  }

  pump() {
    for (const waiter of [...this.waiters]) {
      const found = this.messages.find((message) => waiter.predicate(message));
      if (found !== undefined) {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  }

  waitFor(predicate, { timeout = 5000, label = 'mobile message' } = {}) {
    const existing = this.messages.find((message) => predicate(message));
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.closed) return Promise.reject(new Error(`mobile closed before ${label}`));
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeout);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  rejectWaiters(error) {
    for (const waiter of [...this.waiters]) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters = [];
  }

  close() {
    this.rejectWaiters(new Error('mobile closed'));
    if (this.closed) return;
    try {
      this.socket.close(1000, 'test done');
    } catch {
      // already closed
    }
    try {
      this.socket.terminate();
    } catch {
      // already terminated
    }
  }
}

async function waitForCommandApplied(baseUrl, auth, mobile, commandId) {
  const message = await mobile.waitFor(
    (item) =>
      item.type === 'command.updated' &&
      item.command &&
      item.command.id === commandId &&
      item.command.state === 'applied',
    { label: `command ${commandId} applied` },
  );
  assert.equal(message.command.state, 'applied');

  const fetched = await waitFor(
    async () => {
      const res = await http(baseUrl, `/api/commands/${commandId}`, {
        headers: { cookie: auth.cookieHeader },
      });
      return res.status === 200 && res.json?.state === 'applied' ? res.json : false;
    },
    { label: `relay command ${commandId} applied` },
  );
  assert.equal(fetched.state, 'applied');
  assert.equal(fetched.failure, undefined);
  return fetched;
}

function writeHeaders(auth, extra = {}) {
  return {
    cookie: auth.cookieHeader,
    origin: ORIGIN,
    'x-csrf-token': auth.csrfToken,
    ...extra,
  };
}

async function waitForRelayDetail(baseUrl, auth, sessionId, predicate, label) {
  return waitFor(
    async () => {
      const res = await http(baseUrl, `/api/sessions/${sessionId}`, {
        headers: { cookie: auth.cookieHeader },
      });
      if (res.status !== 200 || !res.json) return false;
      return predicate(res.json) ? res.json : false;
    },
    { label, timeout: 6000 },
  );
}

test('AgentDaemon ↔ relay ↔ mobile: enroll, session, followup, questions, cancel, offline/reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-e2e-'));
  let app;
  let daemon;
  let mobile;

  try {
    const config = loadConfig({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '8787',
      DATABASE_PATH: join(dir, 'relay.sqlite'),
      ENROLL_TOKEN,
      PUBLIC_ORIGIN: ORIGIN,
      SESSION_TTL_DAYS: '30',
      LOG_LEVEL: 'silent',
    });
    app = createRelayApp({ config, logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object', 'relay must expose a TCP port');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}`;

    // 1. Enroll, pair/redeem, then start the real AgentDaemon against the real relay.
    const enroll = await http(baseUrl, '/api/agents/enroll', {
      method: 'POST',
      headers: { 'x-enroll-token': ENROLL_TOKEN },
      body: {
        name: 'E2E MacBook',
        agentVersion: '0.1.0',
        dshVersion: 'fake-0.1.0',
        capabilities: ['sessions.read', 'commands.write'],
      },
    });
    assert.equal(enroll.status, 200);
    const { computerId, agentSecret } = enroll.json;
    assert.equal(typeof computerId, 'string');
    assert.equal(typeof agentSecret, 'string');

    const pairing = await http(baseUrl, '/api/agent/pairing-codes', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentSecret}` },
    });
    assert.equal(pairing.status, 200);

    const redeemed = await http(baseUrl, '/api/pairing/redeem', {
      method: 'POST',
      headers: { origin: ORIGIN },
      body: { code: pairing.json.code, deviceName: 'E2E Phone' },
    });
    assert.equal(redeemed.status, 200);
    const cookie = parseSessionCookie(redeemed);
    const auth = {
      computerId,
      csrfToken: redeemed.json.csrfToken,
      cookieHeader: `${cookie.name}=${cookie.value}`,
    };
    assert.equal(typeof auth.csrfToken, 'string');
    assert.ok(auth.csrfToken.length > 0);

    const driver = new FakeDshDriver();
    const store = new MemoryCommandResultStore();
    const daemonLogs = [];
    daemon = new AgentDaemon({
      relayUrl: baseUrl,
      computerId,
      agentSecret,
      driver,
      store,
      WebSocketImpl: WebSocket,
      pollMs: 40,
      reconnectBaseMs: 40,
      random: () => 0.5,
      agentVersion: '0.1.0',
      computerName: 'E2E MacBook',
      dshVersion: 'fake-0.1.0',
      logger: {
        info: (line) => daemonLogs.push(line),
        warn: (line) => daemonLogs.push(line),
        error: (line) => daemonLogs.push(line),
      },
    });
    daemon.start();

    const online = await waitFor(
      async () => {
        const res = await http(baseUrl, '/api/computer', {
          headers: { cookie: auth.cookieHeader },
        });
        return res.status === 200 && res.json?.status === 'online' ? res.json : false;
      },
      { label: 'relay /api/computer online' },
    );
    assert.equal(online.id, computerId);
    assert.equal(online.dsh.status, 'ready');
    assert.equal(online.dsh.version, 'fake-0.1.0');
    assert.equal(daemon.currentState(), 'ready');

    const initialSessions = await http(baseUrl, '/api/sessions', {
      headers: { cookie: auth.cookieHeader },
    });
    assert.equal(initialSessions.status, 200);
    assert.deepEqual(initialSessions.json.items, []);
    assert.equal(initialSessions.json.stale, false);

    // 2. Issue a realtime ticket, connect /ws/mobile, and consume the snapshot.
    const ticketRes = await http(baseUrl, '/api/realtime/ticket', {
      method: 'POST',
      headers: writeHeaders(auth),
    });
    assert.equal(ticketRes.status, 200);
    mobile = new MobileClient(`${wsUrl}/ws/mobile?ticket=${encodeURIComponent(ticketRes.json.ticket)}`);
    await mobile.opened;
    const snapshot = await mobile.waitFor((message) => message.type === 'snapshot', {
      label: 'mobile snapshot',
    });
    assert.equal(snapshot.computer.id, computerId);
    assert.equal(snapshot.computer.status, 'online');
    assert.deepEqual(snapshot.sessions, []);
    await mobile.waitFor(
      (message) => message.type === 'sync.state' && message.state === 'synced',
      { label: 'mobile synced state' },
    );

    // 3a. Mobile creates a session through real daemon RPC to FakeDshDriver.
    const createRes = await http(baseUrl, '/api/sessions', {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-create-session' }),
      body: {
        workspaceId: 'workspace-default',
        title: 'E2E 会话',
        prompt: '请检查项目状态',
      },
    });
    assert.equal(createRes.status, 202);
    const createCommand = createRes.json;
    assert.equal(createCommand.action, 'create_session');
    assert.ok(['queued', 'delivered', 'applying'].includes(createCommand.state));
    await waitForCommandApplied(baseUrl, auth, mobile, createCommand.id);

    const driverSessions = await driver.listSessions();
    assert.equal(driverSessions.length, 1);
    assert.equal(driverSessions[0].title, 'E2E 会话');
    assert.equal(driverSessions[0].workspace.id, 'workspace-default');
    assert.ok(driverSessions[0].workspace.name.length > 0);
    const sessionId = driverSessions[0].id;

    let detail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) => value.summary?.id === sessionId && value.summary?.title === 'E2E 会话',
      'relay to store created session detail',
    );
    assert.equal(detail.summary.status, 'running');
    assert.ok(detail.activeRun, 'created session must expose activeRun');
    const firstRunId = detail.activeRun.id;
    assert.equal(detail.messages[0].role, 'user');
    assert.equal(detail.messages[0].text, '请检查项目状态');

    await mobile.waitFor(
      (message) =>
        message.type === 'session.event' &&
        message.sessionId === sessionId &&
        message.event?.type === 'session.updated',
      { label: 'mobile created session event' },
    );

    // 3b. Send a followup message and verify the fake driver and relay both change.
    const detailBeforeFollowup = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) => value.activeRun?.id === firstRunId,
      'current detail before followup',
    );
    const followupRes = await http(baseUrl, `/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-followup' }),
      body: {
        clientMessageId: 'e2e-msg-1',
        text: '请继续分析',
        mode: 'followup',
        expectedRunId: firstRunId,
        expectedSequence: detailBeforeFollowup.sequence,
      },
    });
    assert.equal(followupRes.status, 202);
    assert.equal(followupRes.json.action, 'send_message');
    await waitForCommandApplied(baseUrl, auth, mobile, followupRes.json.id);

    const driverAfterFollowup = await driver.readSession(sessionId);
    assert.ok(driverAfterFollowup.messages.some((message) => message.text === '请继续分析'));
    assert.equal(driverAfterFollowup.activeRun?.id, firstRunId);
    assert.equal(driverAfterFollowup.summary.sequence, detailBeforeFollowup.sequence + 1);

    detail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) =>
        value.sequence === detailBeforeFollowup.sequence + 1 &&
        value.messages.some((message) => message.text === '请继续分析'),
      'relay detail after followup',
    );
    assert.equal(detail.summary.status, 'running');

    // 3c. Fake driver pauses on a question; mobile answers it through relay RPC.
    driver.advanceToWaiting([
      {
        id: 'q-env',
        header: '选择环境',
        prompt: '请选择要检查的环境',
        multiple: false,
        allowText: false,
        options: [{ id: 'prod', label: '生产' }],
        version: 1,
      },
    ]);
    const waitingDetail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) => value.summary.status === 'waiting_input' && value.pendingQuestions?.length === 1,
      'relay detail waiting for answer',
    );
    assert.equal(waitingDetail.pendingQuestions[0].id, 'q-env');
    assert.equal(waitingDetail.pendingQuestions[0].version, 1);

    const answerRes = await http(baseUrl, `/api/runs/${firstRunId}/answers`, {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-answer' }),
      body: {
        sessionId,
        questionVersion: 1,
        answers: [{ questionId: 'q-env', optionIds: ['prod'] }],
      },
    });
    assert.equal(answerRes.status, 202);
    assert.equal(answerRes.json.action, 'answer_questions');
    await waitForCommandApplied(baseUrl, auth, mobile, answerRes.json.id);

    const driverAfterAnswer = await driver.readSession(sessionId);
    assert.equal(driverAfterAnswer.pendingQuestions, undefined);
    assert.equal(driverAfterAnswer.activeRun?.status, 'running');
    assert.equal(driverAfterAnswer.summary.status, 'running');
    assert.equal(driverAfterAnswer.summary.lastActivity, '已收到回答');

    detail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) =>
        value.summary.status === 'running' &&
        value.pendingQuestions === undefined &&
        value.messages.some((message) => message.text === '请继续分析'),
      'relay detail after answer',
    );
    assert.equal(detail.summary.status, 'running');

    // 3d. Enter waiting_input again, then cancel the run through relay RPC.
    driver.advanceToWaiting([
      {
        id: 'q-cancel',
        header: '继续确认',
        prompt: '是否继续取消测试',
        multiple: false,
        allowText: false,
        options: [{ id: 'yes', label: '是' }],
        version: 2,
      },
    ]);
    await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) =>
        value.summary.status === 'waiting_input' &&
        value.pendingQuestions?.[0]?.version === 2,
      'relay detail waiting before cancel',
    );

    const cancelRes = await http(baseUrl, `/api/runs/${firstRunId}/cancel`, {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-cancel' }),
      body: { sessionId, expectedRunId: firstRunId },
    });
    assert.equal(cancelRes.status, 202);
    assert.equal(cancelRes.json.action, 'cancel_run');
    await waitForCommandApplied(baseUrl, auth, mobile, cancelRes.json.id);

    const driverAfterCancel = await driver.readSession(sessionId);
    assert.equal(driverAfterCancel.activeRun, undefined);
    assert.equal(driverAfterCancel.pendingQuestions, undefined);
    assert.equal(driverAfterCancel.summary.status, 'idle');
    assert.equal(driverAfterCancel.summary.lastActivity, '已停止');

    const idleDetail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) =>
        value.summary.status === 'idle' &&
        value.activeRun === undefined &&
        value.pendingQuestions === undefined,
      'relay detail after cancel',
    );
    assert.equal(idleDetail.summary.lastActivity, '已停止');

    // 3e. daemon.stop() makes relay reject writes while offline; restart recovers.
    await daemon.stop();
    const offline = await waitFor(
      async () => {
        const res = await http(baseUrl, '/api/computer', {
          headers: { cookie: auth.cookieHeader },
        });
        return res.status === 200 && res.json?.status === 'offline' ? res.json : false;
      },
      { label: 'relay /api/computer offline' },
    );
    assert.equal(offline.status, 'offline');
    await mobile.waitFor(
      (message) =>
        message.type === 'computer.updated' &&
        message.computer.id === computerId &&
        message.computer.status === 'offline',
      { label: 'mobile offline update' },
    );

    const rejected = await http(baseUrl, '/api/sync', {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-offline-sync' }),
      body: {},
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.json.error.code, 'COMPUTER_OFFLINE');
    assert.equal(rejected.json.error.retryable, true);

    daemon.start();
    await waitFor(
      async () => {
        const res = await http(baseUrl, '/api/computer', {
          headers: { cookie: auth.cookieHeader },
        });
        return res.status === 200 && res.json?.status === 'online' ? res.json : false;
      },
      { label: 'relay /api/computer back online' },
    );
    await mobile.waitFor(
      (message) =>
        message.type === 'computer.updated' &&
        message.computer.id === computerId &&
        message.computer.status === 'online',
      { label: 'mobile online update' },
    );

    const detailAfterReconnect = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) => value.summary.status === 'idle' && value.activeRun === undefined,
      'detail after reconnect',
    );
    const recoveredRes = await http(baseUrl, `/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: writeHeaders(auth, { 'idempotency-key': 'e2e-recovered-followup' }),
      body: {
        clientMessageId: 'e2e-msg-recovered',
        text: '重连后继续',
        mode: 'followup',
        expectedSequence: detailAfterReconnect.sequence,
      },
    });
    assert.equal(recoveredRes.status, 202);
    assert.equal(recoveredRes.json.action, 'send_message');
    await waitForCommandApplied(baseUrl, auth, mobile, recoveredRes.json.id);

    const driverAfterRecovery = await driver.readSession(sessionId);
    assert.ok(driverAfterRecovery.messages.some((message) => message.text === '重连后继续'));
    assert.equal(driverAfterRecovery.summary.status, 'running');
    assert.ok(driverAfterRecovery.activeRun);

    const recoveredDetail = await waitForRelayDetail(
      baseUrl,
      auth,
      sessionId,
      (value) => value.messages.some((message) => message.text === '重连后继续'),
      'relay detail after reconnect followup',
    );
    assert.equal(recoveredDetail.summary.status, 'running');

    // Store was actually exercised by RpcExecutor for the applied command IDs.
    const stored = await store.get(recoveredRes.json.id);
    assert.equal(stored?.ok, true);
    assert.equal(stored?.action, 'send_message');
    assert.equal(
      daemonLogs.some((line) => line.startsWith('handshake:REJECTED')),
      false,
      'AgentDaemon must not see a rejected handshake',
    );
  } finally {
    mobile?.close();
    if (daemon) await daemon.stop().catch(() => undefined);
    if (app) await app.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
