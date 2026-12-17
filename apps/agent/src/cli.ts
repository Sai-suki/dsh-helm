#!/usr/bin/env node
import process from 'node:process';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFileCommandStore } from './command-store.js';
import { AgentDaemon, type AgentLogger } from './daemon.js';
import {
  CliDshDriver,
  CLI_DSH_CAPABILITIES,
  CLI_DSH_UNSUPPORTED_CAPABILITIES,
} from './cli-driver.js';
import { DshDriverError, type DshDriver, type DshHealth, type WorkspaceSnapshot } from './driver.js';
import { FakeDshDriver } from './fake-driver.js';
import {
  CredentialsError,
  credentialsExist,
  normalizeRelayUrl,
  readCredentials,
  resolveCredentialsPath,
  writeCredentials,
  type AgentCredentials,
} from './config-file.js';

export const AGENT_VERSION = '0.1.0';
const FAKE_DRIVER_CAPABILITIES = [
  'sessions.read',
  'workspaces.read',
  'session.create',
  'session.message',
  'run.cancel',
  'run.answer_questions',
  'session.rename',
] as const;

export type DriverChoice = 'dsh' | 'fake';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const defaultIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

class PublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicError';
  }
}

const HELP = `helm-agent ${AGENT_VERSION}

用法:
  helm-agent connect --relay <http(s) URL> --name <电脑名> [--enroll-token <value>]
                     [--credentials <path>] [--driver dsh|fake]
  helm-agent pair [--credentials <path>] [--relay <http(s) URL>]
  helm-agent doctor [--driver dsh|fake]
  helm-agent --help
  helm-agent --version

命令:
  connect   首次使用 enroll-token 登记电脑并保存凭据，打印 5 分钟配对码/URL，
            然后保持与 relay 的连接（SIGINT/SIGTERM 优雅退出）。
  pair      用已保存凭据向 relay 生成一个新的配对码并打印，不启动连接。
  doctor    只读检查 driver 的 health / listWorkspaces。

选项:
  --relay <url>           relay 地址，例如 https://relay.example.com
  --name <name>           电脑名（首次登记必填）
  --enroll-token <value>  首次登记的 enroll token（凭据不存在时必填）
  --credentials <path>    凭据文件路径，默认 ~/.config/helm/agent.json
  --driver <dsh|fake>     dsh 驱动（默认 dsh）或本地演示用 fake 驱动
  --help, -h              显示帮助
  --version, -V           显示版本

环境变量:
  HELM_RELAY_URL          未传 --relay 时的默认 relay 地址
`;

/* -------------------------------------------------------------------------- */
/* Argument parsing                                                            */
/* -------------------------------------------------------------------------- */

interface ParsedArgs {
  command: string | undefined;
  flags: Map<string, string>;
  help: boolean;
  version: boolean;
}

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  connect: ['relay', 'name', 'enroll-token', 'credentials', 'driver'],
  pair: ['credentials', 'relay'],
  doctor: ['driver'],
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string>();
  let command: string | undefined;
  let help = false;
  let version = false;
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? '';
    if (token === '--help' || token === '-h') {
      help = true;
      index += 1;
      continue;
    }
    if (token === '--version' || token === '-V') {
      version = true;
      index += 1;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      let value: string | undefined;
      if (eq >= 0) {
        value = token.slice(eq + 1);
        index += 1;
      } else {
        value = argv[index + 1];
        index += 2;
      }
      if (name.length === 0) throw new UsageError('未知参数：--');
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        throw new UsageError(`参数 --${name} 需要一个值`);
      }
      if (flags.has(name)) throw new UsageError(`参数 --${name} 重复`);
      flags.set(name, value);
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      throw new UsageError(`未知参数：${token}`);
    }
    if (command !== undefined) throw new UsageError(`多余的参数：${token}`);
    command = token;
    index += 1;
  }
  return { command, flags, help, version };
}

function assertKnownFlags(command: string, flags: Map<string, string>): void {
  const allowed = COMMAND_FLAGS[command];
  if (allowed === undefined) return;
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) {
      throw new UsageError(`命令 ${command} 不支持参数 --${name}`);
    }
  }
}

function envRelayUrl(): string | undefined {
  const value = process.env.HELM_RELAY_URL;
  const trimmed = value === undefined ? '' : value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseDriver(value: string | undefined): DriverChoice {
  const choice = value ?? 'dsh';
  if (choice !== 'dsh' && choice !== 'fake') {
    throw new UsageError('--driver 只支持 dsh 或 fake');
  }
  return choice;
}

/* -------------------------------------------------------------------------- */
/* Relay HTTP                                                                  */
/* -------------------------------------------------------------------------- */

const HTTP_TIMEOUT_MS = 15_000;

interface EnrollResponse {
  computerId: string;
  agentSecret: string;
}

interface PairingResponse {
  code: string;
  expiresAt: string;
  pairUrl: string;
}

type JsonResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; code: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body?: Record<string, unknown>,
): Promise<JsonResult> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    const timeout = name === 'TimeoutError' || name === 'AbortError';
    throw new PublicError(timeout ? '访问 relay 超时' : '无法连接 relay');
  }
  const text = await response.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    if (isRecord(parsed)) {
      const nested = isRecord(parsed.error) ? parsed.error : parsed;
      if (typeof nested.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(nested.code)) {
        code = nested.code;
      }
    }
    return { ok: false, status: response.status, code };
  }
  if (!isRecord(parsed)) {
    throw new PublicError('relay 返回了无法解析的响应');
  }
  return { ok: true, body: parsed };
}

function decodeEnroll(body: Record<string, unknown>): EnrollResponse {
  const { computerId, agentSecret } = body;
  if (
    typeof computerId !== 'string' ||
    typeof agentSecret !== 'string' ||
    computerId.length === 0 ||
    agentSecret.length === 0
  ) {
    throw new PublicError('relay 的登记响应缺少字段');
  }
  return { computerId, agentSecret };
}

function decodePairing(body: Record<string, unknown>): PairingResponse {
  const { code, expiresAt, pairUrl } = body;
  if (
    typeof code !== 'string' ||
    typeof expiresAt !== 'string' ||
    typeof pairUrl !== 'string' ||
    code.length === 0 ||
    pairUrl.length === 0
  ) {
    throw new PublicError('relay 的配对响应缺少字段');
  }
  return { code, expiresAt, pairUrl };
}

async function enrollComputer(options: {
  relayUrl: string;
  name: string;
  enrollToken: string;
  dshVersion: string;
  capabilities: readonly string[];
}): Promise<EnrollResponse> {
  const result = await postJson(
    `${options.relayUrl}/api/agents/enroll`,
    { 'x-enroll-token': options.enrollToken },
    {
      name: options.name,
      agentVersion: AGENT_VERSION,
      dshVersion: options.dshVersion,
      capabilities: [...options.capabilities],
    },
  );
  if (!result.ok) {
    throw new PublicError(`登记失败：${result.code}（HTTP ${result.status}）`);
  }
  return decodeEnroll(result.body);
}

async function createPairingCode(
  relayUrl: string,
  agentSecret: string,
): Promise<PairingResponse> {
  const result = await postJson(`${relayUrl}/api/agent/pairing-codes`, {
    authorization: `Bearer ${agentSecret}`,
  });
  if (!result.ok) {
    throw new PublicError(`生成配对码失败：${result.code}（HTTP ${result.status}）`);
  }
  return decodePairing(result.body);
}

function formatPairing(pairing: PairingResponse): string {
  return [
    `配对码（5 分钟内有效）：${pairing.code}`,
    `配对地址：${pairing.pairUrl}`,
    `过期时间：${pairing.expiresAt}`,
  ].join('\n');
}

/* -------------------------------------------------------------------------- */
/* Drivers                                                                     */
/* -------------------------------------------------------------------------- */

function buildDriver(choice: DriverChoice): DshDriver {
  if (choice === 'fake') return new FakeDshDriver();
  return new CliDshDriver();
}

function buildErrorLogger(io: CliIo): AgentLogger {
  const line = (level: string) => (message: string) => {
    io.stderr(`[agent ${level}] ${message}\n`);
  };
  return { info: line('info'), warn: line('warn'), error: line('error') };
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

interface ConnectDeps {
  io: CliIo;
  keepRunning?: boolean;
}

async function runConnect(flags: Map<string, string>, deps: ConnectDeps): Promise<number> {
  const { io } = deps;
  const driverChoice = parseDriver(flags.get('driver'));
  const credentialsPath = resolveCredentialsPath(flags.get('credentials'));
  const relayFlag = flags.get('relay') ?? envRelayUrl();
  const relayUrl = relayFlag === undefined ? undefined : normalizeRelayUrl(relayFlag);
  const nameFlag = flags.get('name')?.trim();
  const enrollToken = flags.get('enroll-token');

  let credentials: AgentCredentials;
  const exists = await credentialsExist(credentialsPath);
  if (exists) {
    credentials = await readCredentials(credentialsPath);
    if (relayUrl !== undefined && relayUrl !== credentials.relayUrl) {
      throw new PublicError(
        `凭据文件属于其他 relay（${credentials.relayUrl}），拒绝复用；请换 --credentials 或删除旧凭据`,
      );
    }
    io.stdout(`已复用凭据：${credentialsPath}\n`);
  } else {
    const required: string[] = [];
    if (relayUrl === undefined) required.push('--relay');
    if (nameFlag === undefined || nameFlag.length === 0) required.push('--name');
    if (enrollToken === undefined) required.push('--enroll-token');
    if (required.length > 0) {
      throw new UsageError(
        `首次登记缺少必填参数：${required.join(' ')}（或缺少可用的凭据文件）`,
      );
    }
    if (relayUrl === undefined || nameFlag === undefined) {
      throw new UsageError('首次登记缺少 --relay 或 --name');
    }
    if (nameFlag.length > 100) throw new UsageError('--name 过长（最多 100 字符）');

    const enrolled = await enrollComputer({
      relayUrl,
      name: nameFlag,
      enrollToken: enrollToken ?? '',
      dshVersion: driverChoice === 'fake' ? 'fake-0.1.0' : '',
      capabilities:
        driverChoice === 'fake'
          ? [...FAKE_DRIVER_CAPABILITIES]
          : [...CLI_DSH_CAPABILITIES],
    });
    const now = new Date().toISOString();
    credentials = {
      version: 1,
      relayUrl,
      computerId: enrolled.computerId,
      agentSecret: enrolled.agentSecret,
      computerName: nameFlag,
      createdAt: now,
      updatedAt: now,
    };
    await writeCredentials(credentialsPath, credentials);
    io.stdout(`已登记电脑 ${nameFlag}，凭据写入 ${credentialsPath}（0600）\n`);
  }

  const pairing = await createPairingCode(credentials.relayUrl, credentials.agentSecret);
  io.stdout(`${formatPairing(pairing)}\n`);

  const driver = buildDriver(driverChoice);
  if (driverChoice === 'fake') {
    io.stdout('驱动：fake（本地演示驱动，不会调用真实 dsh）\n');
  } else {
    io.stdout('驱动：dsh\n');
  }
  const store = createFileCommandStore(path.join(path.dirname(credentialsPath), 'commands.json'));
  const daemon = new AgentDaemon({
    relayUrl: credentials.relayUrl,
    computerId: credentials.computerId,
    agentSecret: credentials.agentSecret,
    driver,
    store,
    agentVersion: AGENT_VERSION,
    computerName: credentials.computerName ?? credentials.computerId,
    dshVersion: driverChoice === 'fake' ? 'fake-0.1.0' : 'unknown',
    capabilities:
      driverChoice === 'fake'
        ? [...FAKE_DRIVER_CAPABILITIES]
        : [...CLI_DSH_CAPABILITIES],
    ...(driverChoice === 'fake'
      ? {}
      : { unsupportedCapabilities: [...CLI_DSH_UNSUPPORTED_CAPABILITIES] }),
    logger: buildErrorLogger(io),
  });

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    io.stderr(`收到 ${signal}，正在停止…\n`);
    void daemon
      .stop()
      .catch(() => undefined)
      .then(() => {
        io.stdout('已停止。\n');
        if (deps.keepRunning) process.exit(0);
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  daemon.start();
  io.stdout('已启动：按 Ctrl+C 停止。\n');
  if (!deps.keepRunning) return 0;
  // Keep the event loop alive until a signal arrives.
  return await new Promise<number>(() => undefined);
}

async function runPair(flags: Map<string, string>, io: CliIo): Promise<number> {
  const credentialsPath = resolveCredentialsPath(flags.get('credentials'));
  const credentials = await readCredentials(credentialsPath);
  const relayFlag = flags.get('relay') ?? envRelayUrl();
  let relayUrl = credentials.relayUrl;
  if (relayFlag !== undefined) {
    const normalized = normalizeRelayUrl(relayFlag);
    if (normalized !== credentials.relayUrl) {
      throw new PublicError(
        `--relay 与凭据中保存的 relay（${credentials.relayUrl}）不一致`,
      );
    }
    relayUrl = normalized;
  }
  const pairing = await createPairingCode(relayUrl, credentials.agentSecret);
  io.stdout(`${formatPairing(pairing)}\n`);
  return 0;
}

async function runDoctor(flags: Map<string, string>, io: CliIo): Promise<number> {
  const driverChoice = parseDriver(flags.get('driver'));
  const driver = buildDriver(driverChoice);
  io.stdout(`driver: ${driverChoice}\n`);

  let health: DshHealth;
  try {
    health = await driver.health();
  } catch (error) {
    if (error instanceof DshDriverError) {
      io.stderr(`doctor 失败：${error.code} ${error.message}\n`);
      return 1;
    }
    io.stderr('doctor 失败：DSH_UNAVAILABLE\n');
    return 1;
  }
  const version = health.version === undefined ? '' : ` version=${health.version}`;
  io.stdout(`health: ${health.status}${version}\n`);
  if (health.capabilities !== undefined) {
    io.stdout(`capabilities: ${health.capabilities.join(',')}\n`);
  }
  if (health.unsupportedCapabilities !== undefined) {
    io.stdout(
      `unsupported: ${health.unsupportedCapabilities.join(',')}\n`,
    );
  }

  let workspaces: WorkspaceSnapshot[];
  try {
    workspaces = await driver.listWorkspaces();
  } catch (error) {
    if (error instanceof DshDriverError) {
      io.stderr(`doctor 读取工作区失败：${error.code} ${error.message}\n`);
      return 1;
    }
    io.stderr('doctor 读取工作区失败：DSH_UNAVAILABLE\n');
    return 1;
  }
  io.stdout(`workspaces: ${workspaces.length}\n`);
  for (const workspace of workspaces) {
    io.stdout(`  - ${workspace.id} ${workspace.name}\n`);
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/* Entry                                                                       */
/* -------------------------------------------------------------------------- */

export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`参数错误：${error.message}\n运行 helm-agent --help 查看用法。\n`);
      return 2;
    }
    throw error;
  }
  if (parsed.help) {
    io.stdout(HELP);
    return 0;
  }
  if (parsed.version) {
    io.stdout(`${AGENT_VERSION}\n`);
    return 0;
  }
  const command = parsed.command;
  if (command === undefined) {
    io.stderr(`缺少命令。\n\n${HELP}`);
    return 2;
  }
  try {
    assertKnownFlags(command, parsed.flags);
    switch (command) {
      case 'connect':
        return await runConnect(parsed.flags, { io, keepRunning: true });
      case 'pair':
        return await runPair(parsed.flags, io);
      case 'doctor':
        return await runDoctor(parsed.flags, io);
      default:
        throw new UsageError(`未知命令：${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`参数错误：${error.message}\n运行 helm-agent --help 查看用法。\n`);
      return 2;
    }
    if (error instanceof CredentialsError || error instanceof PublicError) {
      io.stderr(`错误：${error.message}\n`);
      return 1;
    }
    io.stderr('错误：发生未预期的内部错误\n');
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    () => {
      process.stderr.write('错误：发生未预期的内部错误\n');
      process.exit(1);
    },
  );
}
