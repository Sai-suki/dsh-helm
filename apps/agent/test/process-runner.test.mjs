import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { createDshProcessRunner, runJsonCommand } from '../dist/process-runner.js';
import { DshDriverError } from '../dist/driver.js';

const NODE = process.execPath;
const ECHO = fileURLToPath(new URL('./fixtures/echo-stdin.mjs', import.meta.url));

test('stdin 经管道传递，参数仍为数组且与正文分离', async () => {
  // 使用 node + 固定 fixture，避免以 `-e` 后跟选项被 node 自身解析。
  const runner = createDshProcessRunner({ executable: NODE });
  const payload = '--mode steer; $(echo x) "q" \'s\'';
  const { stdout, stderr } = await runner.run(
    [ECHO, '--session', 's-1', '--mode', 'followup', '-'],
    { stdin: payload },
  );
  assert.equal(stderr, '');
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed.args, ['--session', 's-1', '--mode', 'followup', '-']);
  assert.equal(parsed.stdin, payload);
});

test('未传 stdin 时关闭 stdin，进程不会挂起', async () => {
  const runner = createDshProcessRunner({ executable: NODE });
  const { stdout } = await runner.run([ECHO]);
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed.args, []);
  assert.equal(parsed.stdin, '');
});

test('旧签名 run(args) 仍可用且返回 JSON 可解析', async () => {
  const runner = createDshProcessRunner({ executable: NODE });
  const value = await runJsonCommand(runner, [
    ECHO,
    '--workspace',
    'w-a',
    '-',
  ]);
  assert.deepEqual(value, { args: ['--workspace', 'w-a', '-'], stdin: '' });
});

test('非法参数/选项被拒绝且不启动进程', async () => {
  const runner = createDshProcessRunner({ executable: NODE });
  await assert.rejects(
    runner.run([ECHO, 'bad\0arg']),
    (error) => error instanceof DshDriverError && error.code === 'DSH_UNSUPPORTED',
  );
  await assert.rejects(
    runner.run([ECHO], { stdin: 123 }),
    (error) => error instanceof DshDriverError && error.code === 'DSH_UNSUPPORTED',
  );
  await assert.rejects(
    runner.run('not-an-array'),
    (error) => error instanceof DshDriverError && error.code === 'DSH_UNSUPPORTED',
  );
});

test('不存在的可执行文件归一化为 DSH_UNAVAILABLE 且不泄露路径', async () => {
  const runner = createDshProcessRunner({
    executable: '/nonexistent/dsh-secret-path',
    timeoutMs: 2_000,
  });
  await assert.rejects(runner.run(['workspaces']), (error) => {
    assert.ok(error instanceof DshDriverError);
    assert.equal(error.code, 'DSH_UNAVAILABLE');
    assert.ok(!error.message.includes('secret-path'));
    return true;
  });
});

test('超时归一化为 DSH_TIMEOUT 且不泄露输出', async () => {
  const runner = createDshProcessRunner({ executable: NODE, timeoutMs: 100 });
  const slow = fileURLToPath(new URL('./fixtures/slow.mjs', import.meta.url));
  await assert.rejects(runner.run([slow]), (error) => {
    assert.ok(error instanceof DshDriverError);
    assert.equal(error.code, 'DSH_TIMEOUT');
    assert.ok(!error.message.includes('SECRET'));
    return true;
  });
});
