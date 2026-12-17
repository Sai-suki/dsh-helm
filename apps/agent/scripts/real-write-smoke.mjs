#!/usr/bin/env node
// 真实 dsh 写命令自检（仅针对隔离测试会话，无工具、只回复 OK）。
// 输出只包含是否成功与回执字段名，不打印消息正文、标题或路径。
import process from 'node:process';
import { CliDshDriver } from '../dist/cli-driver.js';

const TEST_SESSION_ID = 'session-dbb9b595-d217-434c-88dc-1574c5dd140a';
const FIXED_TITLE = '掌舵真实驱动测试';
const PROMPT = '只回复 OK，不要调用任何工具。';

function codeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : 'UNKNOWN';
}

async function main() {
  const driver = new CliDshDriver();
  let failed = false;

  // 1. sendMessage followup（正文走 stdin）
  try {
    const receipt = await driver.sendMessage(TEST_SESSION_ID, {
      clientMessageId: 'real-write-smoke-1',
      text: PROMPT,
      mode: 'followup',
      expectedSequence: 0,
    });
    const sameSession = receipt.sessionId === TEST_SESSION_ID;
    const hasRun = typeof receipt.runId === 'string' && receipt.runId.length > 0;
    const echo = receipt.clientMessageId === 'real-write-smoke-1';
    process.stdout.write(
      `sendMessage: ok sessionMatch=${sameSession} runId=${hasRun ? 'present' : 'missing'} clientMessageIdEcho=${echo}\n`,
    );
    if (!sameSession || !hasRun || !echo) failed = true;
  } catch (error) {
    process.stdout.write(`sendMessage: error code=${codeOf(error)}\n`);
    failed = true;
  }

  // 2. renameSession（固定安全标题）
  try {
    const receipt = await driver.renameSession(TEST_SESSION_ID, FIXED_TITLE);
    const sameSession = receipt.sessionId === TEST_SESSION_ID;
    process.stdout.write(
      `renameSession: ok sessionMatch=${sameSession} action=${receipt.action}\n`,
    );
    if (!sameSession) failed = true;
  } catch (error) {
    process.stdout.write(`renameSession: error code=${codeOf(error)}\n`);
    failed = true;
  }

  process.stdout.write(`result: ${failed ? 'FAILED' : 'OK'}\n`);
  return failed ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stdout.write('result: FAILED\n');
    process.exitCode = 1;
  },
);
