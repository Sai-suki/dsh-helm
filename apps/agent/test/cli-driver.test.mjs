import test from 'node:test';
import assert from 'node:assert/strict';

import { CliDshDriver } from '../dist/cli-driver.js';
import { DshDriverError } from '../dist/driver.js';

const NOW = '2026-01-01T00:00:00.000Z';

const WORKSPACES = [
  { id: 'w-a', path: '/repo/a', title: 'Alpha', session_count: 2 },
  { id: 'w-b', path: '/repo/b/', title: 'Beta', session_count: 1 },
];

function jsonResponse(value) {
  return { stdout: JSON.stringify(value), stderr: '' };
}

function makeDriver(handler, clock = () => NOW) {
  const calls = [];
  const stdins = [];
  const runner = {
    async run(args, options) {
      calls.push([...args]);
      stdins.push(options === undefined ? undefined : options.stdin);
      const result = await handler([...args], calls.length - 1, options);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof result.stdout === 'string'
      ) {
        return result;
      }
      return jsonResponse(result);
    },
  };
  return {
    driver: new CliDshDriver({ runner, clock }),
    calls,
    stdins,
    lastStdin: () => stdins.at(-1),
  };
}

async function expectDriverError(promise, code, messagePart) {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof DshDriverError,
      `expected DshDriverError, got ${error?.name ?? typeof error}`,
    );
    assert.equal(error.code, code);
    if (messagePart !== undefined) {
      assert.ok(
        error.message.includes(messagePart),
        `expected message to contain "${messagePart}", got "${error.message}"`,
      );
    }
    return error;
  }
  assert.fail(`expected DshDriverError(${code}) but operation resolved`);
}

function readSessionHandler(overrides = {}) {
  const read = {
    session_id: 's-1',
    cwd: '/repo/a',
    title: '会话一',
    total_messages: 0,
    messages: [],
    ...(overrides.read ?? {}),
  };
  const status =
    overrides.status !== undefined
      ? overrides.status
      : { session_id: 's-1', running: true };
  const runs = overrides.runs ?? [
    {
      run_id: 'r-1',
      session_id: 's-1',
      state: 'running',
      started_at: '2026-01-01T00:00:01Z',
      ended_at: null,
    },
  ];
  return (args) => {
    switch (args[0]) {
      case 'read':
        return read;
      case 'status':
        return status;
      case 'runs':
        return runs;
      case 'workspaces':
        return WORKSPACES;
      case 'cancel':
        return 'cancel' in overrides
          ? overrides.cancel
          : { run_id: 'r-1', cancelled: true };
      case 'answer':
        return 'answer' in overrides
          ? overrides.answer
          : { ok: true, run_id: 'r-1' };
      default:
        throw new Error(`unexpected command: ${args.join(' ')}`);
    }
  };
}

test('health 与 listWorkspaces 映射字段并只调用预期参数', async () => {
  const { driver, calls } = makeDriver((args) => {
    if (args[0] === '--version') return { stdout: 'dsh version 1.2.3\n', stderr: '' };
    if (args[0] === 'workspaces') return WORKSPACES;
    throw new Error('unexpected command');
  });

  const health = await driver.health();
  assert.deepEqual(health, {
    status: 'ready',
    version: '1.2.3',
    checkedAt: NOW,
    capabilities: [
      'sessions.read',
      'workspaces.read',
      'workspaces.create',
      'message.send',
      'session.create',
      'session.rename',
      'run.cancel',
      'questions.answer',
    ],
    unsupportedCapabilities: ['session.create.title', 'session.delete'],
  });
  assert.deepEqual(calls, [['workspaces'], ['--version']]);

  assert.deepEqual(await driver.listWorkspaces(), [
    { id: 'w-a', name: 'Alpha' },
    { id: 'w-b', name: 'Beta' },
  ]);
  assert.deepEqual(calls[2], ['workspaces']);
  assert.equal(calls.length, 3);
});

test('createWorkspace 调用真实 new-workspace 参数并解析工作区回执', async () => {
  const { driver, calls } = makeDriver((args) => {
    if (args[0] === 'new-workspace') {
      return {
        id: 'w-new',
        path: '/repo/new',
        title: '新项目',
        created: true,
      };
    }
    throw new Error(`unexpected command: ${args.join(' ')}`);
  });

  const receipt = await driver.createWorkspace('/repo//new', '新项目');
  assert.deepEqual(receipt, {
    action: 'create_workspace',
    workspaceId: 'w-new',
    acceptedAt: NOW,
  });
  assert.deepEqual(calls, [['new-workspace', '/repo/new', '--title', '新项目']]);

  const beforeInvalid = calls.length;
  await expectDriverError(
    driver.createWorkspace('relative/path', '无效'),
    'VALIDATION',
  );
  await expectDriverError(
    driver.createWorkspace('/repo/../escape', '无效'),
    'VALIDATION',
  );
  assert.equal(calls.length, beforeInvalid);

  const missingId = makeDriver(() => ({ path: '/repo/new', title: '新项目' })).driver;
  await expectDriverError(missingId.createWorkspace('/repo/new', '新项目'), 'DSH_UNSUPPORTED');
});

test('health 以 workspaces 成功为准，version 不支持时仍 ready 且不编造版本', async () => {
  const { driver, calls } = makeDriver((args) => {
    if (args[0] === 'workspaces') return WORKSPACES;
    if (args[0] === '--version' || args[0] === '--help') {
      const error = new Error('dsh-baton: unknown command');
      error.code = 2;
      throw error;
    }
    throw new Error('unexpected command');
  });

  const degraded = await driver.health();
  assert.deepEqual(degraded, {
    status: 'ready',
    checkedAt: NOW,
    capabilities: [
      'sessions.read',
      'workspaces.read',
      'workspaces.create',
      'message.send',
      'session.create',
      'session.rename',
      'run.cancel',
      'questions.answer',
    ],
    unsupportedCapabilities: ['session.create.title', 'session.delete'],
  });
  assert.equal('version' in degraded, false);
  assert.deepEqual(calls.slice(0, 3), [['workspaces'], ['--version'], ['--help']]);
});

test('health 在 workspaces 失败时不可用且不泄露原始输出', async () => {
  const { driver } = makeDriver((args) => {
    if (args[0] === 'workspaces') {
      const error = new Error('SECRET_WS_STDERR exit code 2');
      error.code = 2;
      throw error;
    }
    throw new Error('unexpected command');
  });

  const error = await expectDriverError(
    driver.health(),
    'DSH_UNAVAILABLE',
    'DSH 当前不可用',
  );
  assert.ok(!error.message.includes('SECRET_WS_STDERR'));
  assert.ok(!error.message.includes('exit code'));
});

test('listSessions 映射 cwd 工作区、过滤、分页并保留空结果', async () => {
  const sessionRows = [
    {
      session_id: 's-1',
      cwd: '/repo/a',
      title: 'One',
      updated_at: '2026-01-03T00:00:00Z',
      running: false,
    },
    {
      session_id: 's-2',
      cwd: '/repo/b',
      title: '   ',
      updated_at: '2026-01-02T00:00:00Z',
      running: true,
    },
    {
      session_id: 's-3',
      cwd: '/private/outside',
      title: 'External',
      updated_at: '2026-01-01T00:00:00Z',
      running: false,
    },
    {
      session_id: 's-4',
      cwd: '/repo/a/',
      title: 'Four',
      updated_at: '2026-01-04T00:00:00Z',
      running: false,
    },
  ];
  const { driver, calls } = makeDriver((args) => {
    if (args[0] === 'workspaces') return WORKSPACES;
    if (args[0] === 'sessions') return sessionRows;
    throw new Error('unexpected command');
  });

  const all = await driver.listSessions();
  assert.deepEqual(all.map((session) => session.id), ['s-1', 's-2', 's-3', 's-4']);
  assert.deepEqual(all[0].workspace, { id: 'w-a', name: 'Alpha' });
  assert.equal(all[0].status, 'idle');
  assert.equal(all[0].updatedAt, '2026-01-03T00:00:00.000Z');
  assert.equal(all[0].sequence, Date.parse('2026-01-03T00:00:00Z'));
  assert.deepEqual(all[1].workspace, { id: 'w-b', name: 'Beta' });
  assert.equal(all[1].title, '最近更新');
  assert.equal(all[1].lastActivity, '最近更新');
  assert.equal(all[1].status, 'running');
  assert.match(all[2].workspace.id, /^external-[0-9a-f]{8}$/);
  assert.match(all[2].workspace.name, /^外部工作区 [0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(all[2].workspace).includes('/private/outside'));
  assert.deepEqual(all[3].workspace, { id: 'w-a', name: 'Alpha' });

  assert.deepEqual(
    (await driver.listSessions({ workspaceId: 'w-a' })).map((session) => session.id),
    ['s-1', 's-4'],
  );
  assert.deepEqual(
    (await driver.listSessions({ limit: 2 })).map((session) => session.id),
    ['s-1', 's-2'],
  );
  assert.deepEqual(
    (await driver.listSessions({ limit: 2, cursor: '2' })).map((session) => session.id),
    ['s-3', 's-4'],
  );
  assert.deepEqual(await driver.listSessions({ workspaceId: 'w-missing' }), []);
  assert.deepEqual(await driver.listSessions({ cursor: '99' }), []);
  assert.equal(calls.filter((args) => args[0] === 'workspaces').length, 1);
  assert.equal(calls.filter((args) => args[0] === 'sessions').length, 6);
  for (const call of calls.filter((args) => args[0] === 'sessions')) {
    assert.deepEqual(call, ['sessions', '--limit', '100']);
  }

  const empty = makeDriver((args) => {
    if (args[0] === 'workspaces') return [];
    if (args[0] === 'sessions') return [];
    throw new Error('unexpected command');
  });
  assert.deepEqual(await empty.driver.listSessions(), []);
  assert.deepEqual(empty.calls, [['workspaces'], ['sessions', '--limit', '100']]);
});

test('真实 dsh 的空 title 与 busy/turn_running 状态可解析', async () => {
  const rows = [
    {
      session_id: 's-real',
      cwd: '/repo/a',
      title: null,
      updated_at: '2026-01-03T00:00:00Z',
      running: false,
    },
  ];
  const { driver } = makeDriver((args) => {
    if (args[0] === 'workspaces') return [{ ...WORKSPACES[0], title: null }];
    if (args[0] === 'sessions') return rows;
    if (args[0] === 'read') {
      return {
        session_id: 's-real',
        cwd: '/repo/a',
        title: null,
        total_messages: 0,
        messages: [],
      };
    }
    if (args[0] === 'status') {
      return { session_id: 's-real', busy: false, turn_running: false, activity: [] };
    }
    if (args[0] === 'runs') return [];
    throw new Error('unexpected command');
  });

  const workspaces = await driver.listWorkspaces();
  assert.deepEqual(workspaces, [{ id: 'w-a', name: '/repo/a' }]);

  const sessions = await driver.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, '最近更新');

  const detail = await driver.readSession('s-real');
  assert.equal(detail.summary.status, 'idle');
  assert.equal(detail.summary.title, '最近更新');
  assert.deepEqual(detail.messages, []);
});

test('readSession 映射 read/status/runs、活动消息与 cwd 工作区', async () => {
  const handler = readSessionHandler({
    read: {
      total_messages: 3,
      messages: [
        { role: 'user', time: '2026-01-01T00:00:00Z', text: 'hi' },
        {
          role: 'assistant',
          time: '2026-01-01T00:00:05Z',
          text: 'done',
          tools: [{ name: 'shell' }, { tool: 'read' }],
        },
        { role: 'system', time: '2026-01-01T00:00:06Z', text: 'ignored' },
      ],
    },
  });
  const { driver, calls } = makeDriver(handler);
  const detail = await driver.readSession('s-1');

  assert.deepEqual(calls, [
    ['read', 's-1', '--last', '100'],
    ['status', 's-1'],
    ['runs', '--session', 's-1', '--limit', '10'],
    ['workspaces'],
  ]);
  assert.equal(detail.summary.id, 's-1');
  assert.equal(detail.summary.title, '会话一');
  assert.deepEqual(detail.summary.workspace, { id: 'w-a', name: 'Alpha' });
  assert.equal(detail.summary.status, 'running');
  assert.equal(detail.summary.updatedAt, '2026-01-01T00:00:06.000Z');
  assert.equal(detail.summary.sequence, Date.parse('2026-01-01T00:00:06Z'));
  assert.equal(detail.sequence, detail.summary.sequence);
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[0].role, 'user');
  assert.equal(detail.messages[0].text, 'hi');
  assert.equal(detail.messages[1].activity?.detail, '2 个工具：shell, read');
  assert.equal(detail.messages[1].activity?.state, 'done');
  assert.equal(detail.activeRun?.id, 'r-1');
  assert.equal(detail.activeRun?.sessionId, 's-1');
  assert.equal(detail.activeRun?.status, 'running');
  assert.equal(detail.activeRun?.startedAt, '2026-01-01T00:00:01.000Z');
  assert.equal(detail.activeRun?.updatedAt, '2026-01-01T00:00:01.000Z');
});

test('readSession 拒绝会话错配与不支持的 status/runs 输出', async () => {
  const mismatch = makeDriver(readSessionHandler({ read: { session_id: 's-other' } }));
  await expectDriverError(
    mismatch.driver.readSession('s-1'),
    'CONFLICT',
    '目标状态已变化',
  );

  const badStatus = makeDriver(readSessionHandler({ status: { status: 'mystery' } }));
  await expectDriverError(
    badStatus.driver.readSession('s-1'),
    'DSH_UNSUPPORTED',
    'dsh status 输出格式不支持',
  );

  const badRuns = makeDriver(
    readSessionHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'bogus',
          started_at: '2026-01-01T00:00:00Z',
        },
      ],
    }),
  );
  await expectDriverError(
    badRuns.driver.readSession('s-1'),
    'DSH_UNSUPPORTED',
    'dsh runs 输出格式不支持',
  );
});

test('sendMessage 用 `-` + stdin 传正文（真实 CLI 不接受 `--`），不泄露正文到参数', async () => {
  const text = '$(touch /tmp/pwned); echo "quoted" && cat \'file\' | tee';
  const { driver, calls, stdins } = makeDriver((args, index) => {
    assert.equal(args[0], 'send');
    return { session_id: 's-1', run_id: `run-${index + 1}`, state: 'queued' };
  });

  const followup = await driver.sendMessage('s-1', {
    clientMessageId: '  cm-keep-1  ',
    text,
    mode: 'followup',
    expectedRunId: 'r-ignored',
    expectedSequence: 7,
  });
  assert.deepEqual(calls[0], ['send', '--session', 's-1', '--mode', 'followup', '-']);
  assert.equal(calls[0].includes('--'), false);
  assert.equal(calls[0].includes(text), false);
  assert.equal(calls[0].at(-1), '-');
  assert.equal(stdins[0], text);
  assert.deepEqual(followup, {
    action: 'send_message',
    sessionId: 's-1',
    runId: 'run-1',
    clientMessageId: '  cm-keep-1  ',
    acceptedAt: NOW,
  });

  const steerText = 'line1; "x" \'y\' $(id) & echo';
  const steer = await driver.sendMessage('s-1', {
    clientMessageId: 'cm-steer-2',
    text: steerText,
    mode: 'steer',
    expectedSequence: 8,
  });
  assert.deepEqual(calls[1], ['send', '--session', 's-1', '--mode', 'steer', '-']);
  assert.equal(calls[1].includes('--'), false);
  assert.equal(stdins[1], steerText);
  assert.equal(steer.action, 'send_message');
  assert.equal(steer.runId, 'run-2');
  assert.equal(steer.clientMessageId, 'cm-steer-2');
  assert.equal(calls.length, 2);
});

test('sendMessage 恶意正文首字符为 `-` 时不会成为新的 CLI 参数', async () => {
  const malicious = '--mode steer --session s-other --help; echo pwned';
  const { driver, calls, stdins } = makeDriver(() => ({
    session_id: 's-1',
    run_id: 'run-x',
    state: 'queued',
  }));

  const receipt = await driver.sendMessage('s-1', {
    clientMessageId: 'cm-dash',
    text: malicious,
    mode: 'followup',
    expectedSequence: 1,
  });

  assert.deepEqual(calls[0], ['send', '--session', 's-1', '--mode', 'followup', '-']);
  assert.equal(calls[0].filter((arg) => arg === '--mode').length, 1);
  assert.equal(calls[0].includes('s-other'), false);
  assert.equal(calls[0].includes('--help'), false);
  assert.equal(calls[0].includes(malicious), false);
  assert.equal(stdins[0], malicious);
  assert.equal(receipt.runId, 'run-x');
  assert.equal(receipt.clientMessageId, 'cm-dash');

  // 真实 CLI 返回的 queued 回执字段可被接受，回执与 clientMessageId 原样回显。
  const real = makeDriver(() => ({
    run_id: 'hrun-mxqwu7zi-f0cfba',
    session_id: 'session-real',
    state: 'queued',
    started_at: '2026-12-17T01:58:25.518Z',
    ended_at: null,
    mode: 'followup',
    backend: 'host',
  }));
  const realReceipt = await real.driver.sendMessage('session-real', {
    clientMessageId: 'cm-real',
    text: '-starts-with-dash',
    mode: 'followup',
    expectedSequence: 0,
  });
  assert.deepEqual(realReceipt, {
    action: 'send_message',
    sessionId: 'session-real',
    runId: 'hrun-mxqwu7zi-f0cfba',
    clientMessageId: 'cm-real',
    acceptedAt: NOW,
  });
  assert.equal(real.lastStdin(), '-starts-with-dash');
});

test('sendMessage 对缺失/伪造/错配确认不回假成功', async () => {
  const input = {
    clientMessageId: 'cm-1',
    text: 'hi',
    mode: 'followup',
    expectedSequence: 0,
  };

  const nonJson = makeDriver(() => ({ stdout: 'SECRET_RAW not-json', stderr: '' }));
  await expectDriverError(
    nonJson.driver.sendMessage('s-1', input),
    'DSH_UNSUPPORTED',
    'unsupported output',
  );

  for (const payload of [
    [],
    { session_id: 's-1' },
    { run_id: 'r-1' },
    { session_id: 's-1', run_id: '' },
    'ok',
    null,
  ]) {
    const { driver } = makeDriver(() => payload);
    await expectDriverError(
      driver.sendMessage('s-1', input),
      'DSH_UNSUPPORTED',
      'dsh send 输出格式不支持',
    );
  }

  const wrongSession = makeDriver(() => ({ session_id: 's-other', run_id: 'r-1' }));
  await expectDriverError(wrongSession.driver.sendMessage('s-1', input), 'CONFLICT');
});

test('createSession 正常发送 prompt，非空 title 在调用 runner 前 unsupported', async () => {
  const prompt = '创建 $(echo x); "q" \'s\'';
  const { driver, calls, stdins } = makeDriver(() => ({ session_id: 's-new', run_id: 'r-new' }));

  const receipt = await driver.createSession('w-a', prompt);
  assert.deepEqual(calls, [['send', '--workspace', 'w-a', '-']]);
  assert.equal(calls[0].includes(prompt), false);
  assert.equal(calls[0].includes('--'), false);
  assert.equal(stdins[0], prompt);
  assert.deepEqual(receipt, {
    action: 'create_session',
    sessionId: 's-new',
    runId: 'r-new',
    acceptedAt: NOW,
  });

  const before = calls.length;
  await expectDriverError(
    driver.createSession('w-a', '正文', '不允许的标题'),
    'DSH_UNSUPPORTED',
    '不支持可靠地设置会话标题',
  );
  assert.equal(calls.length, before);

  const missing = makeDriver(() => ({ session_id: 's-new' }));
  await expectDriverError(
    missing.driver.createSession('w-a', '正文'),
    'DSH_UNSUPPORTED',
    'dsh send --workspace 输出格式不支持',
  );
});

test('cancelRun 校验 run/session 归属并保留参数校验', async () => {
  const handler = readSessionHandler();
  const { driver, calls } = makeDriver(handler);

  const receipt = await driver.cancelRun('r-1', 's-1');
  assert.equal(receipt.action, 'cancel_run');
  assert.equal(receipt.sessionId, 's-1');
  assert.equal(receipt.runId, 'r-1');
  assert.equal(receipt.acceptedAt, NOW);
  assert.deepEqual(calls.at(-1), ['cancel', 'r-1']);

  const callsBeforeMismatch = calls.length;
  await expectDriverError(
    driver.cancelRun('r-other', 's-1'),
    'CONFLICT',
    '目标运行不属于该会话或已不再运行',
  );
  assert.equal(
    calls.slice(callsBeforeMismatch).filter((args) => args[0] === 'cancel').length,
    0,
  );

  const wrongSession = makeDriver(readSessionHandler());
  await expectDriverError(
    wrongSession.driver.cancelRun('r-1', 's-other'),
    'CONFLICT',
    '目标状态已变化',
  );
  assert.equal(
    wrongSession.calls.filter((args) => args[0] === 'cancel').length,
    0,
  );

  const invalid = makeDriver(handler);
  await expectDriverError(
    invalid.driver.cancelRun('   ', 's-1'),
    'VALIDATION',
    'cancelRun 输入无效',
  );
  assert.equal(invalid.calls.length, 0);
});

function waitingHandler(overrides = {}) {
  const runs = overrides.runs ?? [
    {
      run_id: 'r-1',
      session_id: 's-1',
      state: 'waiting_input',
      started_at: '2026-01-01T00:00:01Z',
      ended_at: null,
      question: { id: 'q-1', version: 2 },
    },
  ];
  return readSessionHandler({ runs, ...overrides });
}

test('answerQuestions 校验版本与问题归属，旧版本不允许提交', async () => {
  const validAnswer = [{ questionId: 'q-1', optionIds: ['a'] }];

  const stale = makeDriver(waitingHandler());
  await expectDriverError(
    stale.driver.answerQuestions('r-1', 's-1', 1, validAnswer),
    'CONFLICT',
    '问题版本已变化',
  );
  assert.equal(stale.calls.filter((args) => args[0] === 'answer').length, 0);

  const wrongQuestion = makeDriver(waitingHandler());
  await expectDriverError(
    wrongQuestion.driver.answerQuestions('r-1', 's-1', 2, [
      { questionId: 'q-old', optionIds: ['a'] },
    ]),
    'CONFLICT',
    '当前问题已变化',
  );
  assert.equal(wrongQuestion.calls.filter((args) => args[0] === 'answer').length, 0);

  const wrongRun = makeDriver(waitingHandler());
  await expectDriverError(
    wrongRun.driver.answerQuestions('r-other', 's-1', 2, validAnswer),
    'CONFLICT',
    '目标状态已变化',
  );
  assert.equal(wrongRun.calls.filter((args) => args[0] === 'answer').length, 0);
});

test('answerQuestions 生成稳定 JSON 参数并确认回执', async () => {
  const answers = [
    { questionId: 'q-1', optionIds: ['a', 'b'], text: '补充' },
    { questionId: 'q-2', skip: true },
  ];
  const { driver, calls } = makeDriver(waitingHandler());

  const receipt = await driver.answerQuestions('r-1', 's-1', 2, answers);
  // The real `dsh answer` CLI matches options by label/number via `choose`
  // and rejects `option_ids`; legacy fixtures without a parsed question block
  // pass the given ids through unchanged as `choose`.
  assert.deepEqual(calls.at(-1), [
    'answer',
    'r-1',
    JSON.stringify([
      { question_id: 'q-1', choose: ['a', 'b'], text: '补充' },
      { question_id: 'q-2', skip: true },
    ]),
  ]);
  assert.deepEqual(receipt, {
    action: 'answer_questions',
    sessionId: 's-1',
    runId: 'r-1',
    acceptedAt: NOW,
  });

  const wrongRunConfirmation = makeDriver(
    waitingHandler({ answer: { ok: true, run_id: 'r-other' } }),
  );
  await expectDriverError(
    wrongRunConfirmation.driver.answerQuestions('r-1', 's-1', 2, answers),
    'CONFLICT',
    '目标状态已变化',
  );
});

test('renameSession 发送精确参数并拒绝错配或伪造确认', async () => {
  const title = '新的 "标题"; $(x)';
  const { driver, calls } = makeDriver(() => ({
    ok: true,
    session_id: 's-1',
    title,
  }));

  const receipt = await driver.renameSession('s-1', title);
  assert.deepEqual(calls, [['rename', 's-1', title]]);
  assert.deepEqual(receipt, {
    action: 'rename_session',
    sessionId: 's-1',
    acceptedAt: NOW,
  });

  const wrongTitle = makeDriver(() => ({ ok: true, session_id: 's-1', title: '不同标题' }));
  await expectDriverError(
    wrongTitle.driver.renameSession('s-1', '目标标题'),
    'CONFLICT',
    '目标状态已变化',
  );

  const wrongSession = makeDriver(() => ({ ok: true, session_id: 's-other' }));
  await expectDriverError(
    wrongSession.driver.renameSession('s-1', '目标标题'),
    'CONFLICT',
    '目标状态已变化',
  );

  const forged = makeDriver(() => ({ ok: 'true' }));
  await expectDriverError(
    forged.driver.renameSession('s-1', '目标标题'),
    'DSH_UNSUPPORTED',
    'dsh rename 输出格式不支持',
  );
});

test('非 JSON、退出与超时错误归一化且不泄露原始输出', async () => {
  const badJson = makeDriver(() => ({ stdout: 'SECRET_STDOUT not-json', stderr: '' }));
  const error = await expectDriverError(
    badJson.driver.listWorkspaces(),
    'DSH_UNSUPPORTED',
    'unsupported output',
  );
  assert.ok(!error.message.includes('SECRET_STDOUT'));
  assert.ok(!JSON.stringify(error).includes('SECRET_STDOUT'));

  const exitError = makeDriver(() => {
    throw new Error('SECRET_STDERR exit code 17');
  });
  const normalized = await expectDriverError(
    exitError.driver.listWorkspaces(),
    'DSH_UNAVAILABLE',
    'DSH 当前不可用',
  );
  assert.ok(!normalized.message.includes('SECRET_STDERR'));
  assert.ok(!normalized.message.includes('exit code'));

  const timeout = makeDriver(() => {
    throw new DshDriverError('DSH_TIMEOUT', 'dsh process timed out');
  });
  const timeoutError = await expectDriverError(
    timeout.driver.listWorkspaces(),
    'DSH_TIMEOUT',
    'dsh process timed out',
  );
  assert.equal(timeoutError.retryable, true);

  const rejectSend = makeDriver(() => {
    throw new Error('SECRET_SEND_STDERR');
  });
  const sendError = await expectDriverError(
    rejectSend.driver.sendMessage('s-1', {
      clientMessageId: 'cm-1',
      text: 'hi',
      mode: 'followup',
      expectedSequence: 0,
    }),
    'DSH_UNAVAILABLE',
    'DSH 当前不可用',
  );
  assert.ok(!sendError.message.includes('SECRET_SEND_STDERR'));
});

test('listSessions/readSession 非法输入在 runner 调用前拒绝', async () => {
  const { driver, calls } = makeDriver(() => {
    throw new Error('runner should not be called');
  });

  await expectDriverError(driver.listSessions({ limit: 0 }), 'VALIDATION', 'listSessions 输入无效');
  await expectDriverError(driver.listSessions({ cursor: 'abc' }), 'VALIDATION', 'cursor');
  await expectDriverError(driver.listSessions({ workspaceId: '   ' }), 'VALIDATION', 'workspaceId');
  await expectDriverError(driver.readSession(''), 'VALIDATION', 'readSession 输入无效');
  await expectDriverError(driver.readSession('   '), 'VALIDATION', 'readSession 输入无效');
  assert.equal(calls.length, 0);
});

test('cancelRun 接受真实 CLI 的嵌套回执并拒绝错配的 run/session', async () => {
  // 任务 06E 实测：对真实运行中 run 调用 `dsh cancel <run_id>` 返回
  // run.state='cancelled'、still_busy=false，随后 dsh status 为 cancelled。
  const realCancel = {
    session_id: 's-1',
    run: {
      run_id: 'r-1',
      session_id: 's-1',
      state: 'cancelled',
      started_at: '2026-12-17T02:04:51.395Z',
      ended_at: '2026-12-17T02:04:55.123Z',
    },
    attempts: 1,
    still_busy: false,
    activity: [],
    queued_runs: [],
    backend: 'host',
  };
  const { driver, calls } = makeDriver(readSessionHandler({ cancel: realCancel }));
  const receipt = await driver.cancelRun('r-1', 's-1');
  assert.equal(receipt.action, 'cancel_run');
  assert.equal(receipt.runId, 'r-1');
  assert.equal(receipt.sessionId, 's-1');
  assert.deepEqual(calls.at(-1), ['cancel', 'r-1']);

  // 兼容旧观察到的已完成 run 回执（state='completed'）。
  const completed = makeDriver(
    readSessionHandler({
      cancel: { ...realCancel, run: { ...realCancel.run, state: 'completed' } },
    }),
  );
  assert.equal((await completed.driver.cancelRun('r-1', 's-1')).action, 'cancel_run');

  // 嵌套回执 run_id 错配仍拒绝，且绝不产生成功回执。
  const wrongRun = makeDriver(
    readSessionHandler({
      cancel: { ...realCancel, run: { ...realCancel.run, run_id: 'r-other' } },
    }),
  );
  await expectDriverError(wrongRun.driver.cancelRun('r-1', 's-1'), 'CONFLICT');

  // 顶层 session_id 与预期会话不符拒绝。
  const wrongSession = makeDriver(
    readSessionHandler({
      cancel: { ...realCancel, session_id: 's-other' },
    }),
  );
  await expectDriverError(wrongSession.driver.cancelRun('r-1', 's-1'), 'CONFLICT');

  // 嵌套 run.session_id 与顶层 session_id 自相矛盾时拒绝。
  const inconsistent = makeDriver(
    readSessionHandler({
      cancel: { ...realCancel, run: { ...realCancel.run, session_id: 's-other' } },
    }),
  );
  await expectDriverError(inconsistent.driver.cancelRun('r-1', 's-1'), 'CONFLICT');

  // 顶层缺 session_id、仅嵌套 run.session_id 指向其它会话时也拒绝。
  const nestedOnlyOther = makeDriver(
    readSessionHandler({
      cancel: {
        run: { ...realCancel.run, session_id: 's-other' },
        attempts: 1,
        still_busy: false,
      },
    }),
  );
  await expectDriverError(nestedOnlyOther.driver.cancelRun('r-1', 's-1'), 'CONFLICT');

  // 对其它会话的 cancelRun 调用前检查不通过，不会执行 dsh cancel。
  const noCancelCall = makeDriver(readSessionHandler());
  await expectDriverError(
    noCancelCall.driver.cancelRun('r-1', 's-other'),
    'CONFLICT',
    '目标状态已变化',
  );
  assert.equal(noCancelCall.calls.filter((args) => args[0] === 'cancel').length, 0);
});

test('取消/回答确认缺关键字段或被伪造时为 unsupported', async () => {
  for (const confirmation of [{}, { cancelled: 'yes' }, { cancelled: false }, null]) {
    const { driver } = makeDriver(readSessionHandler({ cancel: confirmation }));
    await expectDriverError(
      driver.cancelRun('r-1', 's-1'),
      'DSH_UNSUPPORTED',
      'dsh cancel 输出格式不支持',
    );
  }

  for (const confirmation of [{}, { ok: 'true' }, { success: 1 }, { state: '' }, null]) {
    const { driver } = makeDriver(waitingHandler({ answer: confirmation }));
    await expectDriverError(
      driver.answerQuestions('r-1', 's-1', 2, [{ questionId: 'q-1', optionIds: ['a'] }]),
      'DSH_UNSUPPORTED',
      'dsh answer 输出格式不支持',
    );
  }

  const statusMismatch = makeDriver(
    readSessionHandler({ status: { session_id: 's-other', running: true } }),
  );
  await expectDriverError(
    statusMismatch.driver.readSession('s-1'),
    'CONFLICT',
    '目标状态已变化',
  );
});


/* -------------------------------------------------------------------------- */
/* Real dsh question block (questions.answer capability)                       */
/* -------------------------------------------------------------------------- */

const REAL_QUESTION = {
  question_id: 'q-0920e7cb',
  count: 1,
  questions: [
    {
      id: 'color',
      header: '颜色',
      question: '请选择一种颜色。',
      multi_select: false,
      options: [
        { number: 1, label: '红色', description: '红色' },
        { number: 2, label: '蓝色', description: '蓝色' },
      ],
      free_text: true,
    },
  ],
};

test('readSession 解析真实 dsh question 块为 pendingQuestions 与 waiting_input 状态', async () => {
  const { driver } = makeDriver(
    waitingHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'waiting',
          started_at: '2026-01-01T00:00:01Z',
          ended_at: null,
          question: REAL_QUESTION,
        },
      ],
    }),
  );

  const detail = await driver.readSession('s-1');
  assert.equal(detail.summary.status, 'waiting_input');
  assert.equal(detail.activeRun?.status, 'waiting_input');
  assert.equal(detail.pendingQuestions?.length, 1);
  const question = detail.pendingQuestions[0];
  assert.equal(question.id, 'color');
  assert.equal(question.header, '颜色');
  assert.equal(question.prompt, '请选择一种颜色。');
  assert.equal(question.multiple, false);
  assert.equal(question.allowText, true);
  assert.equal(Number.isSafeInteger(question.version), true);
  assert.deepEqual(question.options, [
    { id: 'opt-1-红色', label: '红色', description: '红色' },
    { id: 'opt-2-蓝色', label: '蓝色', description: '蓝色' },
  ]);

  // The version is stable across polls for identical content and changes when
  // the pending question changes.
  const again = await driver.readSession('s-1');
  assert.equal(again.pendingQuestions[0].version, question.version);

  const changed = makeDriver(
    waitingHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'waiting',
          started_at: '2026-01-01T00:00:01Z',
          ended_at: null,
          question: {
            ...REAL_QUESTION,
            questions: [{ ...REAL_QUESTION.questions[0], question: '另一个问题？' }],
          },
        },
      ],
    }),
  );
  const changedDetail = await changed.driver.readSession('s-1');
  assert.notEqual(changedDetail.pendingQuestions[0].version, question.version);
});

test('answerQuestions 把选项 id 翻译为真实 dsh answer 需要的 choose 标签', async () => {
  const { driver, calls } = makeDriver(
    waitingHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'waiting',
          started_at: '2026-01-01T00:00:01Z',
          ended_at: null,
          question: REAL_QUESTION,
        },
      ],
      answer: { ok: true, run_id: 'r-1' },
    }),
  );

  const detail = await driver.readSession('s-1');
  const question = detail.pendingQuestions[0];

  // Stale version and unknown question id are rejected before calling dsh.
  await expectDriverError(
    driver.answerQuestions('r-1', 's-1', question.version + 1, [
      { questionId: 'color', optionIds: ['opt-2-蓝色'] },
    ]),
    'CONFLICT',
    '问题版本已变化',
  );
  await expectDriverError(
    driver.answerQuestions('r-1', 's-1', question.version, [
      { questionId: 'other', optionIds: ['opt-2-蓝色'] },
    ]),
    'CONFLICT',
    '当前问题已变化',
  );
  assert.equal(calls.filter((args) => args[0] === 'answer').length, 0);

  const receipt = await driver.answerQuestions('r-1', 's-1', question.version, [
    { questionId: 'color', optionIds: ['opt-2-蓝色'] },
  ]);
  assert.equal(receipt.action, 'answer_questions');
  assert.deepEqual(calls.at(-1), [
    'answer',
    'r-1',
    JSON.stringify([{ question_id: 'color', choose: ['蓝色'] }]),
  ]);
});

test('answerQuestions 支持多选、文本与显式跳过并拒绝空回答', async () => {
  const multi = {
    question_id: 'q-1',
    count: 1,
    questions: [
      {
        id: 'fruit',
        header: '水果',
        question: '选水果',
        multi_select: true,
        options: [
          { number: 1, label: '苹果' },
          { number: 2, label: '香蕉' },
        ],
        free_text: true,
      },
    ],
  };
  const { driver, calls } = makeDriver(
    waitingHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'waiting',
          started_at: '2026-01-01T00:00:01Z',
          ended_at: null,
          question: multi,
        },
      ],
      answer: { ok: true, run_id: 'r-1' },
    }),
  );
  const detail = await driver.readSession('s-1');
  const version = detail.pendingQuestions[0].version;

  await driver.answerQuestions('r-1', 's-1', version, [
    { questionId: 'fruit', optionIds: ['opt-1-苹果', 'opt-2-香蕉'] },
  ]);
  assert.deepEqual(JSON.parse(calls.at(-1)[2]), [
    { question_id: 'fruit', choose: ['苹果', '香蕉'] },
  ]);

  await driver.answerQuestions('r-1', 's-1', version, [
    { questionId: 'fruit', text: '自定义回答' },
  ]);
  assert.deepEqual(JSON.parse(calls.at(-1)[2]), [
    { question_id: 'fruit', text: '自定义回答' },
  ]);

  await driver.answerQuestions('r-1', 's-1', version, [
    { questionId: 'fruit', skip: true },
  ]);
  assert.deepEqual(JSON.parse(calls.at(-1)[2]), [{ question_id: 'fruit', skip: true }]);

  await expectDriverError(
    driver.answerQuestions('r-1', 's-1', version, [{ questionId: 'fruit' }]),
    'VALIDATION',
    'answerQuestions 输入无效',
  );
});

test('answers JSON 通过参数传递且不会触达 send 的 stdin 通道', async () => {
  const { driver, stdins } = makeDriver(
    waitingHandler({
      runs: [
        {
          run_id: 'r-1',
          session_id: 's-1',
          state: 'waiting',
          started_at: '2026-01-01T00:00:01Z',
          ended_at: null,
          question: REAL_QUESTION,
        },
      ],
      answer: { ok: true, run_id: 'r-1' },
    }),
  );
  const detail = await driver.readSession('s-1');
  await driver.answerQuestions('r-1', 's-1', detail.pendingQuestions[0].version, [
    { questionId: 'color', text: '$(touch /tmp/pwned)' },
  ]);
  assert.equal(stdins.at(-1), undefined);
});
