import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const CONFIG_MODULE = new URL('../dist/config-file.js', import.meta.url);

const ENROLL_TOKEN = 'cli-test-enroll-token-7f3a';
const AGENT_SECRET = 'secret-agent-0123456789abcdef';
const COMPUTER_ID = 'cmp_cli_test';
const PAIR_CODE = 'PAIR-CODE-123456';
const PAIR_URL = `https://relay.example.test/pair?code=${PAIR_CODE}`;

function runCli(args, { env = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cli timeout: ${args.join(' ')}\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function startStubRelay() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/agents/enroll') {
        if (req.headers['x-enroll-token'] !== ENROLL_TOKEN) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { code: 'INVALID_ENROLL_TOKEN', message: 'x' } }));
          return;
        }
        res.end(JSON.stringify({ computerId: COMPUTER_ID, agentSecret: AGENT_SECRET }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/agent/pairing-codes') {
        if (req.headers.authorization !== `Bearer ${AGENT_SECRET}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'x' } }));
          return;
        }
        res.end(
          JSON.stringify({
            code: PAIR_CODE,
            expiresAt: '2026-01-01T00:05:00.000Z',
            pairUrl: PAIR_URL,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'helm-cli-'));
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);
}

test('help 与参数校验', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /helm-agent connect/);
  assert.match(help.stdout, /helm-agent pair/);
  assert.match(help.stdout, /helm-agent doctor/);
  assert.equal(help.stderr, '');

  const version = await runCli(['--version']);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const noCommand = await runCli([]);
  assert.equal(noCommand.code, 2);
  assert.match(noCommand.stderr, /缺少命令/);

  const unknownCommand = await runCli(['deploy']);
  assert.equal(unknownCommand.code, 2);
  assert.match(unknownCommand.stderr, /未知命令/);

  const badDriver = await runCli(['doctor', '--driver', 'nope']);
  assert.equal(badDriver.code, 2);
  assert.match(badDriver.stderr, /--driver/);

  const unknownFlag = await runCli(['doctor', '--relay', 'http://127.0.0.1:1']);
  assert.equal(unknownFlag.code, 2);
  assert.match(unknownFlag.stderr, /不支持参数/);

  const missingValue = await runCli(['connect', '--relay']);
  assert.equal(missingValue.code, 2);
  assert.match(missingValue.stderr, /需要一个值/);

  const badRelay = await runCli([
    'connect',
    '--relay',
    'ftp://relay.example',
    '--name',
    'x',
    '--enroll-token',
    't',
    '--credentials',
    join(makeTempDir(), 'agent.json'),
  ]);
  assert.equal(badRelay.code, 1);
  assert.match(badRelay.stderr, /relay 地址无效/);
});

test('doctor --driver fake 只读输出摘要', async () => {
  const result = await runCli(['doctor', '--driver', 'fake']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /driver: fake/);
  assert.match(result.stdout, /health: ready/);
  assert.match(result.stdout, /workspaces: 1/);
  assert.equal(result.stderr, '');
});

test('首次无 enroll-token 拒绝，且不产生凭据文件', async () => {
  const dir = makeTempDir();
  const credentials = join(dir, 'agent.json');
  try {
    const result = await runCli([
      'connect',
      '--relay',
      'http://127.0.0.1:9',
      '--name',
      'Test Mac',
      '--credentials',
      credentials,
    ]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /enroll-token/);
    assert.throws(() => statSync(credentials));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('凭据 0600 原子写入、复用与损坏/权限过宽拒绝', async () => {
  const config = await import(CONFIG_MODULE);
  const dir = makeTempDir();
  const file = join(dir, 'nested', 'agent.json');
  try {
    const credentials = {
      version: 1,
      relayUrl: 'http://127.0.0.1:8787',
      computerId: COMPUTER_ID,
      agentSecret: AGENT_SECRET,
      computerName: 'Test Mac',
    };
    await config.writeCredentials(file, credentials);
    const stat = statSync(file);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700);

    const loaded = await config.readCredentials(file);
    assert.deepEqual(loaded, credentials);
    assert.equal(await config.credentialsExist(file), true);

    // Atomic: no leftover temp files in the directory after write.
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['agent.json']);

    // Overwrite is atomic and reuses the path.
    await config.writeCredentials(file, { ...credentials, computerName: 'Renamed Mac' });
    assert.equal((await config.readCredentials(file)).computerName, 'Renamed Mac');
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // Overly permissive file is refused.
    chmodSync(file, 0o644);
    await assert.rejects(
      () => config.readCredentials(file),
      (error) => error.code === 'CREDENTIALS_PERMISSIONS',
    );
    chmodSync(file, 0o600);

    // Corrupted JSON is refused without echoing contents.
    writeFileSync(file, '{not json', { mode: 0o600 });
    chmodSync(file, 0o600);
    await assert.rejects(
      () => config.readCredentials(file),
      (error) =>
        error.code === 'CREDENTIALS_INVALID' && !String(error.message).includes('not json'),
    );

    // Missing required fields refused.
    writeFileSync(file, JSON.stringify({ version: 1, relayUrl: 'http://x' }), {
      mode: 0o600,
    });
    chmodSync(file, 0o600);
    await assert.rejects(
      () => config.readCredentials(file),
      (error) => error.code === 'CREDENTIALS_INVALID',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connect 首次登记写入凭据并打印配对码，stdout/stderr 不含 secret', async () => {
  const stub = await startStubRelay();
  const dir = makeTempDir();
  const credentials = join(dir, 'agent.json');
  try {
    const child = spawn(
      process.execPath,
      [
        CLI,
        'connect',
        '--relay',
        stub.url,
        '--name',
        'Stub Mac',
        '--enroll-token',
        ENROLL_TOKEN,
        '--credentials',
        credentials,
        '--driver',
        'fake',
      ],
      { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));

    // Wait for the pairing code to appear on stdout, then shut down gracefully.
    const deadline = Date.now() + 6000;
    while (!stdout.includes(PAIR_CODE) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.ok(stdout.includes(PAIR_CODE), `pairing code missing from stdout: ${stdout}\n${stderr}`);
    assert.ok(stdout.includes(PAIR_URL));
    child.kill('SIGINT');
    const { code } = await withTimeout(exited, 6000, 'connect exit');

    assert.equal(code, 0);
    assert.equal(stdout.includes(AGENT_SECRET), false, 'stdout must never contain agentSecret');
    assert.equal(stderr.includes(AGENT_SECRET), false, 'stderr must never contain agentSecret');
    assert.equal(stdout.includes(ENROLL_TOKEN), false, 'stdout must never contain enroll token');
    assert.equal(stderr.includes(ENROLL_TOKEN), false, 'stderr must never contain enroll token');

    const stat = statSync(credentials);
    assert.equal(stat.mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(credentials, 'utf8'));
    assert.equal(stored.computerId, COMPUTER_ID);
    assert.equal(stored.agentSecret, AGENT_SECRET);
    assert.equal(stored.relayUrl, stub.url);

    const enrollCalls = stub.requests.filter((r) => r.url === '/api/agents/enroll');
    assert.equal(enrollCalls.length, 1);
    const enrollBody = JSON.parse(enrollCalls[0].body);
    assert.equal(enrollBody.name, 'Stub Mac');
    assert.equal(enrollCalls[0].headers['x-enroll-token'], ENROLL_TOKEN);
    const pairCalls = stub.requests.filter((r) => r.url === '/api/agent/pairing-codes');
    assert.ok(pairCalls.length >= 1);
    assert.equal(pairCalls[0].headers.authorization, `Bearer ${AGENT_SECRET}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await stub.close();
  }
});

test('pair 复用凭据生成新码且不重新 enroll；无凭据时安全拒绝', async () => {
  const stub = await startStubRelay();
  const dir = makeTempDir();
  const credentials = join(dir, 'agent.json');
  try {
    // Seed credentials through a real connect run that is interrupted gracefully.
    if (!(await import('node:fs')).existsSync(credentials)) {
      const child = spawn(
        process.execPath,
        [
          CLI,
          'connect',
          '--relay',
          stub.url,
          '--name',
          'Reuse Mac',
          '--enroll-token',
          ENROLL_TOKEN,
          '--credentials',
          credentials,
          '--driver',
          'fake',
        ],
        { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      const deadline = Date.now() + 6000;
      while (!stdout.includes(PAIR_CODE) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      child.kill('SIGTERM');
      await withTimeout(
        new Promise((resolve) => child.on('close', resolve)),
        6000,
        'seed connect exit',
      );
    }

    const before = stub.requests.length;
    const pair = await runCli(['pair', '--credentials', credentials]);
    assert.equal(pair.code, 0);
    assert.ok(pair.stdout.includes(PAIR_CODE));
    assert.ok(pair.stdout.includes(PAIR_URL));
    assert.equal(pair.stdout.includes(AGENT_SECRET), false);
    assert.equal(pair.stderr.includes(AGENT_SECRET), false);
    const newRequests = stub.requests.slice(before);
    assert.equal(
      newRequests.filter((r) => r.url === '/api/agents/enroll').length,
      0,
      'pair must not re-enroll',
    );
    assert.equal(
      newRequests.filter((r) => r.url === '/api/agent/pairing-codes').length,
      1,
    );

    const missing = await runCli(['pair', '--credentials', join(dir, 'missing.json')]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /凭据文件不存在/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await stub.close();
  }
});
