import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeDshDriver } from '../dist/fake-driver.js';
import { DshDriverError } from '../dist/driver.js';

const NOW = '2026-01-01T00:00:00.000Z';
const DEFAULT_WORKSPACE = { id: 'workspace-default', name: '默认工作区' };

function makeSession({
  id = 's-1',
  title = '初始会话',
  workspace = DEFAULT_WORKSPACE,
  status = 'idle',
  updatedAt = '2025-12-31T00:00:00.000Z',
  lastActivity = '空闲',
  sequence = 0,
  messages = [],
  ...rest
} = {}) {
  return {
    summary: {
      id,
      title,
      workspace,
      status,
      updatedAt,
      lastActivity,
      sequence,
    },
    messages,
    sequence,
    ...rest,
  };
}

function sampleQuestions(version = 5) {
  return [
    {
      id: 'q-single',
      header: '单选',
      prompt: '请选择一个选项',
      multiple: false,
      allowText: false,
      options: [
        { id: 'a', label: '选项 A' },
        { id: 'b', label: '选项 B' },
      ],
      version,
    },
    {
      id: 'q-multi',
      header: '多选',
      prompt: '可多选并补充文本',
      multiple: true,
      allowText: true,
      options: [
        { id: 'x', label: '选项 X' },
        { id: 'y', label: '选项 Y' },
      ],
      version,
    },
    {
      id: 'q-text',
      header: '文本',
      prompt: '请输入文本',
      multiple: false,
      allowText: true,
      options: [],
      version,
    },
    {
      id: 'q-skip',
      header: '跳过',
      prompt: '可以显式跳过',
      multiple: false,
      allowText: true,
      options: [{ id: 'z', label: '选项 Z' }],
      version,
    },
  ];
}

const legalAnswers = [
  { questionId: 'q-single', optionIds: ['a'] },
  { questionId: 'q-multi', optionIds: ['x', 'y'], text: '补充说明' },
  { questionId: 'q-text', text: '自由文本回答' },
  { questionId: 'q-skip', skip: true },
];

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

test('默认/注入快照与读取副本隔离', async () => {
  const defaultDriver = new FakeDshDriver();
  assert.deepEqual(await defaultDriver.listWorkspaces(), [DEFAULT_WORKSPACE]);
  assert.equal((await defaultDriver.health()).checkedAt, NOW);

  const workspace = { id: 'w-1', name: '工作区一' };
  const session = makeSession({ id: 's-1', workspace });
  const driver = new FakeDshDriver({ workspaces: [workspace], sessions: [session] });

  workspace.name = '外部修改';
  session.summary.title = '外部修改';
  session.messages.push({
    id: 'msg-external',
    role: 'user',
    text: '外部写入',
    createdAt: NOW,
  });

  const workspaces = await driver.listWorkspaces();
  assert.deepEqual(workspaces, [{ id: 'w-1', name: '工作区一' }]);
  workspaces[0].name = '调用方修改';
  assert.equal((await driver.listWorkspaces())[0].name, '工作区一');

  const firstRead = await driver.readSession('s-1');
  assert.equal(firstRead.summary.title, '初始会话');
  assert.equal(firstRead.messages.length, 0);

  firstRead.summary.title = '调用方修改';
  firstRead.messages.push({
    id: 'msg-local',
    role: 'user',
    text: '本地写入',
    createdAt: NOW,
  });

  const secondRead = await driver.readSession('s-1');
  assert.equal(secondRead.summary.title, '初始会话');
  assert.equal(secondRead.messages.length, 0);
});

test('listSessions 按工作区过滤、排序并支持游标分页', async () => {
  const sessions = [
    makeSession({
      id: 's-a',
      updatedAt: '2026-01-01T00:00:00.000Z',
      workspace: { id: 'w-1', name: 'W1' },
    }),
    makeSession({
      id: 's-b',
      updatedAt: '2026-01-03T00:00:00.000Z',
      workspace: { id: 'w-1', name: 'W1' },
    }),
    makeSession({
      id: 's-c',
      updatedAt: '2026-01-03T00:00:00.000Z',
      workspace: { id: 'w-2', name: 'W2' },
    }),
  ];
  const driver = new FakeDshDriver({
    workspaces: [
      { id: 'w-1', name: 'W1' },
      { id: 'w-2', name: 'W2' },
    ],
    sessions,
  });

  assert.deepEqual(
    (await driver.listSessions()).map((session) => session.id),
    ['s-b', 's-c', 's-a'],
  );
  assert.deepEqual(
    (await driver.listSessions({ workspaceId: 'w-1' })).map((session) => session.id),
    ['s-b', 's-a'],
  );
  assert.deepEqual(
    (await driver.listSessions({ limit: 1 })).map((session) => session.id),
    ['s-b'],
  );
  assert.deepEqual(
    (await driver.listSessions({ limit: 1, cursor: '1' })).map((session) => session.id),
    ['s-c'],
  );
  assert.deepEqual(
    (await driver.listSessions({ limit: 1, cursor: '2' })).map((session) => session.id),
    ['s-a'],
  );
  assert.deepEqual(await driver.listSessions({ cursor: '3' }), []);
  assert.deepEqual(await driver.listSessions({ workspaceId: 'missing' }), []);

  await expectDriverError(driver.listSessions({ cursor: 'abc' }), 'VALIDATION', 'cursor');
  await expectDriverError(driver.listSessions({ limit: 0 }), 'VALIDATION', 'limit');
  await expectDriverError(driver.readSession('missing-session'), 'NOT_FOUND', '会话不存在');
});

test('空闲会话 followup 只启动一个 run 并生成消息与活动', async () => {
  const driver = new FakeDshDriver({ sessions: [makeSession()] });

  const receipt = await driver.sendMessage('s-1', {
    clientMessageId: 'cm-start',
    text: '请开始任务',
    mode: 'followup',
    expectedSequence: 0,
  });

  assert.equal(receipt.action, 'send_message');
  assert.equal(receipt.sessionId, 's-1');
  assert.equal(receipt.clientMessageId, 'cm-start');
  assert.equal(receipt.acceptedAt, NOW);
  assert.equal(receipt.sequence, 1);
  assert.equal(typeof receipt.runId, 'string');
  assert.ok(receipt.runId.length > 0);
  assert.equal(driver.applyCount('cm-start'), 1);

  const snapshot = await driver.readSession('s-1');
  assert.equal(snapshot.sequence, 1);
  assert.equal(snapshot.summary.sequence, 1);
  assert.equal(snapshot.summary.status, 'running');
  assert.equal(snapshot.summary.lastActivity, '正在处理');
  assert.equal(snapshot.activeRun?.id, receipt.runId);
  assert.equal(snapshot.activeRun?.status, 'running');
  assert.equal(snapshot.messages.length, 2);

  assert.equal(snapshot.messages[0].role, 'user');
  assert.equal(snapshot.messages[0].text, '请开始任务');
  assert.equal(snapshot.messages[0].mode, 'followup');

  assert.equal(snapshot.messages[1].role, 'assistant');
  assert.equal(snapshot.messages[1].activity?.label, '处理中');
  assert.equal(snapshot.messages[1].activity?.detail, '准备执行');
  assert.equal(snapshot.messages[1].activity?.state, 'running');
});

test('相同 clientMessageId 相同载荷重放保持 applyCount=1 且回执相同，不同载荷冲突', async () => {
  const driver = new FakeDshDriver({ sessions: [makeSession()] });
  const input = {
    clientMessageId: 'cm-replay',
    text: '幂等请求',
    mode: 'followup',
    expectedSequence: 0,
  };

  const firstReceipt = await driver.sendMessage('s-1', input);
  const afterFirst = await driver.readSession('s-1');

  const replayReceipt = await driver.sendMessage('s-1', input);
  assert.deepEqual(replayReceipt, firstReceipt);
  assert.equal(driver.applyCount('cm-replay'), 1);
  assert.deepEqual(await driver.readSession('s-1'), afterFirst);

  await expectDriverError(
    driver.sendMessage('s-1', { ...input, text: '被篡改的载荷' }),
    'CONFLICT',
    'clientMessageId 已被用于不同请求',
  );
  assert.equal(driver.applyCount('cm-replay'), 1);
  assert.deepEqual(await driver.readSession('s-1'), afterFirst);
});

test('expectedSequence 陈旧与运行中 expectedRunId 错误均被拒绝', async () => {
  const driver = new FakeDshDriver({ sessions: [makeSession()] });

  await expectDriverError(
    driver.sendMessage('s-1', {
      clientMessageId: 'cm-stale-idle',
      text: '序号过新',
      mode: 'followup',
      expectedSequence: 1,
    }),
    'CONFLICT',
    '会话状态已变化',
  );
  assert.equal(driver.applyCount('cm-stale-idle'), 0);
  assert.equal((await driver.readSession('s-1')).sequence, 0);

  await expectDriverError(
    driver.sendMessage('s-1', {
      clientMessageId: 'cm-ghost-run',
      text: '空闲会话不应携带运行 ID',
      mode: 'followup',
      expectedRunId: 'run-ghost',
      expectedSequence: 0,
    }),
    'CONFLICT',
    '当前运行已变化',
  );
  assert.equal(driver.applyCount('cm-ghost-run'), 0);
  assert.equal((await driver.readSession('s-1')).sequence, 0);

  const created = await driver.createSession('workspace-default', '运行中的任务');
  const before = await driver.readSession(created.sessionId);

  await expectDriverError(
    driver.sendMessage(created.sessionId, {
      clientMessageId: 'cm-wrong-run',
      text: '错误的运行 ID',
      mode: 'followup',
      expectedRunId: 'run-other',
      expectedSequence: created.sequence,
    }),
    'CONFLICT',
    '当前运行已变化',
  );
  assert.equal(driver.applyCount('cm-wrong-run'), 0);
  assert.deepEqual(await driver.readSession(created.sessionId), before);

  await expectDriverError(
    driver.sendMessage(created.sessionId, {
      clientMessageId: 'cm-stale-running',
      text: '陈旧的序号',
      mode: 'followup',
      expectedRunId: created.runId,
      expectedSequence: created.sequence - 1,
    }),
    'CONFLICT',
    '会话状态已变化',
  );
  assert.equal(driver.applyCount('cm-stale-running'), 0);
  assert.deepEqual(await driver.readSession(created.sessionId), before);
});

test('运行中 followup 不新开 run，steer 记录模式并推进', async () => {
  const driver = new FakeDshDriver();
  const created = await driver.createSession('workspace-default', '起始任务');
  driver.step();
  const beforeFollowup = await driver.readSession(created.sessionId);
  const activeRunId = beforeFollowup.activeRun?.id;
  assert.equal(activeRunId, created.runId);

  const followupReceipt = await driver.sendMessage(created.sessionId, {
    clientMessageId: 'cm-followup',
    text: '补充上下文',
    mode: 'followup',
    expectedRunId: created.runId,
    expectedSequence: beforeFollowup.sequence,
  });
  assert.equal(followupReceipt.runId, created.runId);
  assert.equal(followupReceipt.sequence, beforeFollowup.sequence + 1);
  assert.equal(driver.applyCount('cm-followup'), 1);

  const steerReceipt = await driver.sendMessage(created.sessionId, {
    clientMessageId: 'cm-steer',
    text: '立即更改方向',
    mode: 'steer',
    expectedRunId: created.runId,
    expectedSequence: followupReceipt.sequence,
  });
  assert.equal(steerReceipt.runId, created.runId);
  assert.equal(steerReceipt.sequence, followupReceipt.sequence + 1);
  assert.equal(driver.applyCount('cm-steer'), 1);

  const snapshot = await driver.readSession(created.sessionId);
  assert.equal(snapshot.activeRun?.id, activeRunId);
  assert.equal(snapshot.sequence, steerReceipt.sequence);
  assert.equal(snapshot.summary.sequence, steerReceipt.sequence);
  assert.equal(snapshot.summary.status, 'running');
  assert.equal(snapshot.summary.lastActivity, '已追加指令');

  const appended = snapshot.messages.slice(-2);
  assert.equal(appended[0].role, 'user');
  assert.equal(appended[0].text, '补充上下文');
  assert.equal(appended[0].mode, 'followup');
  assert.equal(appended[1].role, 'user');
  assert.equal(appended[1].text, '立即更改方向');
  assert.equal(appended[1].mode, 'steer');
});

test('step 推进活动，finish/fail 后终态幂等保护', async () => {
  const driver = new FakeDshDriver();
  const created = await driver.createSession('workspace-default', '执行任务');

  driver.step();
  let snapshot = await driver.readSession(created.sessionId);
  assert.equal(snapshot.sequence, 2);
  assert.equal(snapshot.activeRun?.summary, '读取上下文');
  assert.equal(snapshot.messages.at(-1)?.activity?.label, '读取上下文');
  assert.equal(snapshot.messages.at(-1)?.activity?.detail, '正在读取会话上下文');

  driver.step();
  snapshot = await driver.readSession(created.sessionId);
  assert.equal(snapshot.sequence, 3);
  assert.equal(snapshot.activeRun?.summary, '分析问题');

  driver.step();
  snapshot = await driver.readSession(created.sessionId);
  assert.equal(snapshot.sequence, 4);
  assert.equal(snapshot.activeRun?.summary, '生成结果');

  driver.finishRun();
  const finished = await driver.readSession(created.sessionId);
  assert.equal(finished.sequence, 5);
  assert.equal(finished.summary.status, 'idle');
  assert.equal(finished.summary.lastActivity, '已完成');
  assert.equal(finished.activeRun, undefined);
  assert.equal(finished.messages.at(-1)?.activity?.state, 'done');
  assert.equal(finished.messages.at(-1)?.activity?.label, '已完成');

  driver.finishRun();
  driver.failRun();
  assert.deepEqual(await driver.readSession(created.sessionId), finished);

  assert.throws(
    () => driver.step(),
    (error) => {
      assert.ok(error instanceof DshDriverError);
      assert.equal(error.code, 'CONFLICT');
      return true;
    },
  );

  const failingDriver = new FakeDshDriver();
  const failing = await failingDriver.createSession('workspace-default', '会失败的任务');
  failingDriver.failRun();
  const failed = await failingDriver.readSession(failing.sessionId);
  assert.equal(failed.sequence, 2);
  assert.equal(failed.summary.status, 'failed');
  assert.equal(failed.summary.lastActivity, '运行失败');
  assert.equal(failed.activeRun, undefined);
  assert.equal(failed.messages.at(-1)?.activity?.state, 'failed');
  assert.equal(failed.messages.at(-1)?.activity?.label, '运行失败');

  failingDriver.failRun();
  failingDriver.finishRun();
  assert.deepEqual(await failingDriver.readSession(failing.sessionId), failed);
});

test('advanceToWaiting 后拒绝版本不符、缺问题、非法选项、不允许文本与空答案', async () => {
  const driver = new FakeDshDriver();
  const created = await driver.createSession('workspace-default', '需要确认');
  driver.advanceToWaiting(sampleQuestions(5));

  const waiting = await driver.readSession(created.sessionId);
  assert.equal(waiting.sequence, 2);
  assert.equal(waiting.summary.status, 'waiting_input');
  assert.equal(waiting.summary.lastActivity, '等待你的回答');
  assert.equal(waiting.activeRun?.status, 'waiting_input');
  assert.equal(waiting.pendingQuestions?.length, 4);
  assert.deepEqual(
    waiting.pendingQuestions.map((question) => question.version),
    [5, 5, 5, 5],
  );
  assert.equal(waiting.messages.at(-1)?.activity?.label, '等待回答');

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 4, legalAnswers),
    'CONFLICT',
    '当前没有问题等待回答',
  );

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, legalAnswers.slice(0, 3)),
    'VALIDATION',
    '每个待回答问题都需要回答或显式跳过',
  );

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, [
      legalAnswers[0],
      { questionId: 'q-multi', optionIds: ['x', 'unknown'] },
      legalAnswers[2],
      legalAnswers[3],
    ]),
    'VALIDATION',
    '所选选项不属于当前问题',
  );

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, [
      { questionId: 'q-single', text: '这里不允许文本' },
      legalAnswers[1],
      legalAnswers[2],
      legalAnswers[3],
    ]),
    'VALIDATION',
    '当前问题不允许文本回答',
  );

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, [
      legalAnswers[0],
      legalAnswers[1],
      { questionId: 'q-text' },
      legalAnswers[3],
    ]),
    'VALIDATION',
    '回答不能为空',
  );

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, [
      legalAnswers[0],
      legalAnswers[1],
      { questionId: 'q-text', text: '   ' },
      legalAnswers[3],
    ]),
    'VALIDATION',
    '回答不能为空',
  );

  assert.deepEqual(await driver.readSession(created.sessionId), waiting);
});

test('四种合法回答均可提交并恢复运行', async () => {
  const driver = new FakeDshDriver();
  const created = await driver.createSession('workspace-default', '等待合法回答');
  driver.advanceToWaiting(sampleQuestions(5));
  const waiting = await driver.readSession(created.sessionId);
  assert.equal(waiting.sequence, 2);

  const receipt = await driver.answerQuestions(
    created.runId,
    created.sessionId,
    5,
    legalAnswers,
  );

  assert.equal(receipt.action, 'answer_questions');
  assert.equal(receipt.sessionId, created.sessionId);
  assert.equal(receipt.runId, created.runId);
  assert.equal(receipt.sequence, 3);
  assert.equal(receipt.acceptedAt, NOW);

  const resumed = await driver.readSession(created.sessionId);
  assert.equal(resumed.sequence, 3);
  assert.equal(resumed.summary.status, 'running');
  assert.equal(resumed.summary.lastActivity, '已收到回答');
  assert.equal(resumed.pendingQuestions, undefined);
  assert.equal(resumed.activeRun?.status, 'running');
  assert.equal(resumed.activeRun?.summary, '继续处理');
  assert.equal(resumed.messages.at(-1)?.activity?.label, '继续处理');
  assert.equal(resumed.messages.at(-1)?.activity?.detail, '已收到回答，继续执行');
  assert.equal(resumed.messages.at(-1)?.activity?.state, 'running');

  await expectDriverError(
    driver.answerQuestions(created.runId, created.sessionId, 5, legalAnswers),
    'CONFLICT',
    '当前没有问题等待回答',
  );
  assert.deepEqual(await driver.readSession(created.sessionId), resumed);
});

test('取消活动 run 幂等，非当前 run 或错 session 不误取消', async () => {
  const driver = new FakeDshDriver();
  const sessionA = await driver.createSession('workspace-default', '会话 A');
  const sessionB = await driver.createSession('workspace-default', '会话 B');

  const beforeB = await driver.readSession(sessionB.sessionId);
  await expectDriverError(
    driver.cancelRun(sessionB.runId, sessionA.sessionId),
    'CONFLICT',
    '运行不属于当前会话',
  );
  assert.deepEqual(await driver.readSession(sessionB.sessionId), beforeB);

  // finishRun 处理最先创建的会话 A，使旧 run 进入终态。
  driver.finishRun();
  const afterFinishA = await driver.readSession(sessionA.sessionId);
  assert.equal(afterFinishA.activeRun, undefined);
  assert.equal(afterFinishA.summary.status, 'idle');

  // 在会话 A 启动新的活动 run。
  const followupReceipt = await driver.sendMessage(sessionA.sessionId, {
    clientMessageId: 'cm-new-run',
    text: '开始第二轮',
    mode: 'followup',
    expectedSequence: afterFinishA.sequence,
  });
  const withNewRun = await driver.readSession(sessionA.sessionId);
  assert.equal(withNewRun.activeRun?.id, followupReceipt.runId);
  assert.equal(withNewRun.sequence, followupReceipt.sequence);

  // 取消已经终态的旧 run 不应取消当前活动的 run。
  const oldRunReceipt = await driver.cancelRun(sessionA.runId, sessionA.sessionId);
  assert.equal(oldRunReceipt.action, 'cancel_run');
  assert.equal(oldRunReceipt.sequence, withNewRun.sequence);
  assert.deepEqual(await driver.readSession(sessionA.sessionId), withNewRun);

  driver.advanceToWaiting(sampleQuestions(2));
  const waitingA = await driver.readSession(sessionA.sessionId);
  assert.equal(waitingA.pendingQuestions?.length, 4);
  assert.equal(waitingA.activeRun?.status, 'waiting_input');

  const cancelReceipt = await driver.cancelRun(followupReceipt.runId, sessionA.sessionId);
  assert.equal(cancelReceipt.action, 'cancel_run');
  assert.equal(cancelReceipt.runId, followupReceipt.runId);
  assert.equal(cancelReceipt.sequence, waitingA.sequence + 1);

  const cancelled = await driver.readSession(sessionA.sessionId);
  assert.equal(cancelled.sequence, waitingA.sequence + 1);
  assert.equal(cancelled.summary.status, 'idle');
  assert.equal(cancelled.summary.lastActivity, '已停止');
  assert.equal(cancelled.activeRun, undefined);
  assert.equal(cancelled.pendingQuestions, undefined);
  assert.equal(cancelled.messages.at(-1)?.activity?.label, '已取消');
  assert.equal(cancelled.messages.at(-1)?.activity?.state, 'done');

  const repeatedReceipt = await driver.cancelRun(followupReceipt.runId, sessionA.sessionId);
  assert.deepEqual(repeatedReceipt, cancelReceipt);
  assert.deepEqual(await driver.readSession(sessionA.sessionId), cancelled);

  // 会话 B 的运行始终未受影响。
  const finalB = await driver.readSession(sessionB.sessionId);
  assert.equal(finalB.activeRun?.id, sessionB.runId);
  assert.equal(finalB.activeRun?.status, 'running');
  assert.equal(finalB.sequence, beforeB.sequence);
});

test('createSession 原子创建、保留 prompt、拒绝未知 workspace 并支持 rename', async () => {
  const driver = new FakeDshDriver({ workspaces: [{ id: 'w-1', name: '工作区一' }] });

  await expectDriverError(driver.createSession('missing', '你好'), 'NOT_FOUND', '工作区不存在');
  assert.deepEqual(await driver.listSessions(), []);

  await expectDriverError(driver.createSession('w-1', '   '), 'VALIDATION', 'prompt');
  assert.deepEqual(await driver.listSessions(), []);

  await expectDriverError(driver.createSession('w-1', '你好', '   '), 'VALIDATION', 'title');
  assert.deepEqual(await driver.listSessions(), []);

  const prompt = '  第一行\n第二行   第三行  ';
  const receipt = await driver.createSession('w-1', prompt);
  assert.equal(receipt.action, 'create_session');
  assert.equal(receipt.sequence, 1);
  assert.equal(receipt.acceptedAt, NOW);
  assert.equal(typeof receipt.sessionId, 'string');
  assert.equal(typeof receipt.runId, 'string');

  const created = await driver.readSession(receipt.sessionId);
  assert.equal(created.summary.title, '第一行 第二行 第三行');
  assert.equal(created.summary.workspace.id, 'w-1');
  assert.equal(created.summary.workspace.name, '工作区一');
  assert.equal(created.sequence, 1);
  assert.equal(created.messages.length, 2);
  assert.equal(created.messages[0].role, 'user');
  assert.equal(created.messages[0].text, prompt);
  assert.equal(created.messages[0].mode, 'followup');
  assert.equal(created.messages[1].role, 'assistant');
  assert.equal(created.messages[1].activity?.state, 'running');

  await expectDriverError(
    driver.renameSession(receipt.sessionId, '   '),
    'VALIDATION',
    'title',
  );
  assert.deepEqual(await driver.readSession(receipt.sessionId), created);
  await expectDriverError(
    driver.renameSession('missing-session', '新标题'),
    'NOT_FOUND',
    '会话不存在',
  );

  const renameReceipt = await driver.renameSession(receipt.sessionId, '重命名后的会话');
  assert.equal(renameReceipt.action, 'rename_session');
  assert.equal(renameReceipt.sessionId, receipt.sessionId);
  assert.equal(renameReceipt.sequence, 2);

  const renamed = await driver.readSession(receipt.sessionId);
  assert.equal(renamed.summary.title, '重命名后的会话');
  assert.equal(renamed.summary.lastActivity, '已重命名会话');
  assert.equal(renamed.summary.sequence, 2);
  assert.deepEqual(renamed.messages, created.messages);

  const longPrompt = '一'.repeat(35);
  const longReceipt = await driver.createSession('w-1', longPrompt);
  const longSession = await driver.readSession(longReceipt.sessionId);
  assert.equal(longSession.summary.title, `${'一'.repeat(30)}…`);
  assert.equal(longSession.messages[0].text, longPrompt);
});

test('queueFailure 一次失败后恢复，且内部错误文本不泄露', async () => {
  const driver = new FakeDshDriver();

  driver.queueFailure(new Error('raw stderr secret-token /tmp/private'));
  const healthError = await expectDriverError(
    driver.health(),
    'DSH_UNAVAILABLE',
    'DSH 当前不可用',
  );
  assert.equal(healthError.retryable, true);
  assert.equal(healthError.message.includes('secret-token'), false);
  assert.equal(healthError.message.includes('/tmp/private'), false);
  assert.deepEqual(healthError.toApiError(), {
    code: 'DSH_UNAVAILABLE',
    message: 'DSH 当前不可用',
    retryable: true,
  });

  const health = await driver.health();
  assert.equal(health.status, 'ready');
  assert.equal(health.version, 'fake-0.1.0');
  assert.equal(health.checkedAt, NOW);

  driver.queueFailure('CONFLICT');
  const conflict = await expectDriverError(
    driver.listWorkspaces(),
    'CONFLICT',
    '目标状态已变化',
  );
  assert.equal(conflict.retryable, false);
  assert.deepEqual(await driver.listWorkspaces(), [DEFAULT_WORKSPACE]);

  driver.queueFailure({ code: 'NOT_A_REAL_CODE', message: '自定义失败' });
  const fallback = await expectDriverError(driver.health(), 'DSH_UNAVAILABLE');
  assert.equal(fallback.retryable, true);
  assert.equal((await driver.health()).status, 'ready');

  driver.queueFailure({ code: 'VALIDATION', message: '自定义校验失败', retryable: false });
  await expectDriverError(driver.listWorkspaces(), 'VALIDATION', '自定义校验失败');
  assert.deepEqual(await driver.listWorkspaces(), [DEFAULT_WORKSPACE]);
});
