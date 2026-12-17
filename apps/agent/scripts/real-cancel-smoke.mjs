#!/usr/bin/env node
// 真实 dsh 运行中取消自检（仅针对隔离测试会话，固定安全长任务：本地 sleep 后回复 OK，
// 不调用外网、不修改文件）。脚本最多尝试 3 次；输出只包含状态字段与 runId 是否匹配，
// 不打印消息正文、标题或路径。
import process from 'node:process';
import { CliDshDriver } from '../dist/cli-driver.js';
import { createDshProcessRunner } from '../dist/process-runner.js';

const TEST_SESSION_ID = 'session-dbb9b595-d217-434c-88dc-1574c5dd140a';
const MAX_ATTEMPTS = 3;
const TERMINAL_STATES = new Set(['completed', 'cancelled', 'canceled', 'aborted', 'failed']);

function promptFor(seconds) {
  return (
    `请使用本地 shell 工具运行命令 sleep ${seconds}（只运行这一条命令，` +
    '不要访问网络，不要读取或修改任何文件），命令结束后只回复 OK。'
  );
}

function codeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : 'UNKNOWN';
}

const runner = createDshProcessRunner();

async function rawJson(args) {
  const { stdout } = await runner.run(args);
  return JSON.parse(stdout.trim());
}

async function runState(runId) {
  try {
    const parsed = await rawJson(['status', runId]);
    return typeof parsed.state === 'string' ? parsed.state : 'unknown';
  } catch {
    return 'lookup-failed';
  }
}

async function sessionStatusSummary() {
  try {
    const parsed = await rawJson(['status', TEST_SESSION_ID]);
    return {
      busy: parsed.busy,
      turn_running: parsed.turn_running,
      activityCount: Array.isArray(parsed.activity) ? parsed.activity.length : 0,
      lastTurn: parsed.last_turn?.turn ?? null,
    };
  } catch {
    return { busy: null, turn_running: null, activityCount: null, lastTurn: null };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attempt(driver, index) {
  const sleepSeconds = 45 + index * 45; // 45, 90, 135
  const summary = {
    attempt: index + 1,
    sleepSeconds,
    pre: null,
    runId: null,
    cancelReceipt: null,
    cancelError: null,
    postState: null,
    postPolled: false,
    postSession: null,
  };

  summary.pre = await sessionStatusSummary();

  let receipt;
  try {
    receipt = await driver.sendMessage(TEST_SESSION_ID, {
      clientMessageId: `real-cancel-smoke-${index + 1}`,
      text: promptFor(sleepSeconds),
      mode: 'followup',
      expectedSequence: 0,
    });
  } catch (error) {
    summary.cancelError = `send:${codeOf(error)}`;
    return summary;
  }
  summary.runId = receipt.runId;
  const beforeCancelState = await runState(receipt.runId);

  try {
    const cancelReceipt = await driver.cancelRun(receipt.runId, TEST_SESSION_ID);
    summary.cancelReceipt = {
      action: cancelReceipt.action,
      sessionMatch: cancelReceipt.sessionId === TEST_SESSION_ID,
      runMatch: cancelReceipt.runId === receipt.runId,
    };
  } catch (error) {
    summary.cancelError = `cancel:${codeOf(error)}`;
  }

  // 轮询 run 状态，最多 60 秒等待终态。
  let state = beforeCancelState;
  const deadline = Date.now() + 60_000;
  while (!TERMINAL_STATES.has(state) && Date.now() < deadline) {
    await sleep(2_000);
    state = await runState(receipt.runId);
  }
  summary.postState = state;
  summary.preCancelState = beforeCancelState;
  summary.postSession = await sessionStatusSummary();
  summary.postPolled = true;
  return summary;
}

async function main() {
  const driver = new CliDshDriver();
  const results = [];
  for (let index = 0; index < MAX_ATTEMPTS; index += 1) {
    const result = await attempt(driver, index);
    results.push(result);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    const cancelled =
      result.cancelError === null &&
      (result.postState === 'cancelled' ||
        result.postState === 'canceled' ||
        result.postState === 'aborted');
    if (cancelled) break;
  }

  const proved = results.some(
    (result) =>
      result.cancelError === null &&
      (result.postState === 'cancelled' ||
        result.postState === 'canceled' ||
        result.postState === 'aborted'),
  );
  process.stdout.write(`cancelProved: ${proved}\n`);
  return proved ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stdout.write(`result: FAILED ${codeOf(error)}\n`);
    process.exitCode = 1;
  },
);
