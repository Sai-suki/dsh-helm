#!/usr/bin/env node
// 真实 dsh 只读自检：仅调用 health/listWorkspaces/listSessions/readSession。
// 输出仅包含数量与是否成功，不打印消息正文、会话标题或任何文件系统路径。
// 不会发送、取消、回答或改名真实会话。
import process from 'node:process';
import { CliDshDriver } from '../dist/cli-driver.js';

function fail(step, error) {
  const code =
    error !== null && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : 'UNKNOWN';
  process.stdout.write(`${step}: error code=${code}\n`);
}

async function main() {
  const driver = new CliDshDriver();
  let failed = false;

  // 1. health
  let healthOk = false;
  try {
    const health = await driver.health();
    healthOk = health.status === 'ready';
    process.stdout.write(
      `health: ok=${healthOk} status=${health.status} version=${
        health.version === undefined ? 'unknown' : 'present'
      }\n`,
    );
  } catch (error) {
    fail('health', error);
  }
  if (!healthOk) failed = true;

  // 2. listWorkspaces
  let workspaceCount = 0;
  try {
    const workspaces = await driver.listWorkspaces();
    workspaceCount = workspaces.length;
    process.stdout.write(`listWorkspaces: ok count=${workspaceCount}\n`);
  } catch (error) {
    fail('listWorkspaces', error);
    failed = true;
  }

  // 3. listSessions
  let sessions = [];
  let sessionsOk = false;
  try {
    sessions = await driver.listSessions({ limit: 20 });
    sessionsOk = true;
    process.stdout.write(`listSessions: ok count=${sessions.length}\n`);
  } catch (error) {
    fail('listSessions', error);
    failed = true;
  }

  // 4. readSession（仅在存在会话时）
  if (!sessionsOk) {
    process.stdout.write('readSession: skipped (listSessions failed)\n');
  } else if (sessions.length === 0) {
    process.stdout.write('readSession: skipped (no sessions present; verified health and listWorkspaces only)\n');
  } else {
    const target = sessions[0];
    try {
      const detail = await driver.readSession(target.id);
      const active = detail.activeRun === undefined ? 'none' : 'present';
      process.stdout.write(
        `readSession: ok messages=${detail.messages.length} status=${detail.summary.status} activeRun=${active}\n`,
      );
    } catch (error) {
      fail('readSession', error);
      failed = true;
    }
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
