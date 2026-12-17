import os from 'node:os';
import path from 'node:path';
import { createFileCommandStore, type CommandResultStore } from './command-store.js';
import { AgentDaemon, type AgentClock, type AgentLogger, type AgentWebSocketConstructor } from './daemon.js';
import { CLI_DSH_CAPABILITIES, CLI_DSH_UNSUPPORTED_CAPABILITIES, CliDshDriver } from './cli-driver.js';
import type { DshDriver } from './driver.js';
import {
  CredentialsError,
  credentialsExist,
  normalizeRelayUrl,
  readCredentials,
  resolveCredentialsPath,
  writeCredentials,
  type AgentCredentials,
} from './config-file.js';

/* -------------------------------------------------------------------------- */
/* Public plugin metadata                                                      */
/* -------------------------------------------------------------------------- */

export const name = 'dsh-helm';
export const inject: readonly string[] = ['tools'];

export const AGENT_VERSION = '0.1.0';

export const CONFIGURE_MESSAGE = '在插件设置中填写 relayUrl 与 enrollToken';

/* -------------------------------------------------------------------------- */
/* Config / deps / tool result types                                           */
/* -------------------------------------------------------------------------- */

export interface HelmPluginConfig {
  relayUrl?: string;
  enrollToken?: string;
  computerName?: string;
  credentialsPath?: string;
  autoStart?: boolean;
}

export interface HelmToolResult {
  ok: boolean;
  [key: string]: unknown;
}

export interface HelmPluginDeps {
  fetch?: typeof fetch;
  clock?: AgentClock;
  driver?: DshDriver;
  store?: CommandResultStore;
  capabilities?: readonly string[];
  unsupportedCapabilities?: readonly string[];
  computerName?: string;
  agentVersion?: string;
  dshVersion?: string;
  logger?: AgentLogger;
  WebSocketImpl?: AgentWebSocketConstructor;
  pollMs?: number;
  hostname?: () => string;
}

export type HelmRuntimePhase =
  | 'stopped'
  | 'unconfigured'
  | 'needs_enroll'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'error';

export interface HelmPluginRuntime {
  /** Background start: resolves once the first attempt settled; never rejects. */
  start(): Promise<void>;
  /** Idempotent stop of the daemon; resolves once the socket is closed. */
  stop(): Promise<void>;
  /** Current runtime phase, for tests/diagnostics. */
  phase(): HelmRuntimePhase;
  /** `helm_pair` implementation: create a 5-minute pairing code for the mobile App. */
  pair(): Promise<HelmToolResult>;
  /** `helm_status` implementation: sanitized connection/capability summary. */
  status(): Promise<HelmToolResult>;
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Log-safe error code: never includes messages, payloads or secrets. */
function errorCodeOf(error: unknown): string {
  if (error instanceof CredentialsError) return error.code;
  if (isRecord(error) && typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) {
    return error.code;
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,64}$/.test(error.name)) return error.name;
  return 'UNKNOWN';
}

function isoFromClock(clock: AgentClock): string {
  const value = clock();
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  return new Date().toISOString();
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function relayOriginOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).origin;
  } catch {
    return '';
  }
}

function configStep(missing: readonly string[]): HelmToolResult {
  return {
    ok: false,
    step: 'configure',
    message: CONFIGURE_MESSAGE,
    missing: [...missing],
  };
}

interface PairingResponse {
  code: string;
  expiresAt: string;
  pairUrl: string;
}

/* -------------------------------------------------------------------------- */
/* Runtime                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Plugin runtime: lazily enrolls/reuses credentials, owns the agent daemon and
 * backs the `helm_pair` / `helm_status` tools. Every public method resolves
 * (never rejects) with a structured result so a DSH tool call cannot crash the
 * host process.
 */
export function createPluginRuntime(
  config: HelmPluginConfig = {},
  deps: HelmPluginDeps = {},
): HelmPluginRuntime {
  const fetchImpl: typeof fetch = deps.fetch ?? ((...args) => fetch(...args));
  const clock: AgentClock = deps.clock ?? (() => new Date().toISOString());
  const logger: AgentLogger = deps.logger ?? {};
  const capabilities = [...(deps.capabilities ?? CLI_DSH_CAPABILITIES)];
  const unsupported = [...(deps.unsupportedCapabilities ?? CLI_DSH_UNSUPPORTED_CAPABILITIES)];
  const agentVersion = deps.agentVersion ?? AGENT_VERSION;
  const dshVersion = deps.dshVersion ?? 'unknown';

  const configRelay = nonEmpty(config.relayUrl);
  const enrollToken = nonEmpty(config.enrollToken);
  const configComputerName =
    nonEmpty(config.computerName) ?? nonEmpty(deps.computerName) ?? undefined;

  let relayUrl: string | undefined;
  if (configRelay !== undefined) {
    try {
      relayUrl = normalizeRelayUrl(configRelay);
    } catch {
      relayUrl = undefined;
    }
  }

  let currentPhase: HelmRuntimePhase = 'stopped';
  let startPromise: Promise<void> | undefined;
  let disposePromise: Promise<void> | undefined;
  let disposed = false;
  let daemon: AgentDaemon | undefined;
  let credentials: AgentCredentials | undefined;
  let lastErrorCode: string | undefined;

  function credentialsPath(): string {
    const configured = nonEmpty(config.credentialsPath);
    return resolveCredentialsPath(configured);
  }

  function computerNameOf(): string {
    if (credentials?.computerName !== undefined) return credentials.computerName;
    if (configComputerName !== undefined) return configComputerName;
    try {
      if (deps.hostname !== undefined) return deps.hostname();
      return os.hostname() || 'dsh-helm';
    } catch {
      return 'dsh-helm';
    }
  }

  async function postJson(
    url: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; code: string }> {
    let response: Response;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      response = await fetchImpl(url, init);
    } catch (error) {
      return { ok: false, code: `NETWORK_${errorCodeOf(error)}` };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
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
      return { ok: false, code };
    }
    if (!isRecord(parsed)) return { ok: false, code: 'RELAY_RESPONSE_INVALID' };
    return { ok: true, body: parsed };
  }

  async function enroll(baseUrl: string, token: string): Promise<AgentCredentials> {
    const result = await postJson(
      `${baseUrl}/api/agents/enroll`,
      { 'x-enroll-token': token },
      {
        name: computerNameOf(),
        agentVersion,
        dshVersion,
        capabilities,
      },
    );
    if (!result.ok) throw Object.assign(new Error('ENROLL_FAILED'), { code: result.code });
    const { computerId, agentSecret } = result.body;
    if (typeof computerId !== 'string' || typeof agentSecret !== 'string' || computerId.length === 0 || agentSecret.length === 0) {
      throw Object.assign(new Error('ENROLL_FAILED'), { code: 'RELAY_RESPONSE_INVALID' });
    }
    const now = isoFromClock(clock);
    const next: AgentCredentials = {
      version: 1,
      relayUrl: baseUrl,
      computerId,
      agentSecret,
      computerName: computerNameOf(),
      createdAt: now,
      updatedAt: now,
    };
    await writeCredentials(credentialsPath(), next);
    return next;
  }

  async function initialize(): Promise<void> {
    if (disposed) {
      currentPhase = 'stopped';
      return;
    }
    if (relayUrl === undefined) {
      currentPhase = 'unconfigured';
      return;
    }
    const filePath = credentialsPath();
    let resolved: AgentCredentials;
    let exists = false;
    try {
      exists = await credentialsExist(filePath);
    } catch (error) {
      lastErrorCode = errorCodeOf(error);
      currentPhase = 'error';
      return;
    }
    try {
      if (exists) {
        resolved = await readCredentials(filePath);
        if (resolved.relayUrl !== relayUrl) {
          lastErrorCode = 'CREDENTIALS_RELAY_MISMATCH';
          currentPhase = 'error';
          return;
        }
      } else {
        if (enrollToken === undefined) {
          currentPhase = 'needs_enroll';
          return;
        }
        resolved = await enroll(relayUrl, enrollToken);
      }
    } catch (error) {
      lastErrorCode = errorCodeOf(error);
      currentPhase = 'error';
      logger.warn?.(`plugin-start-failed:${lastErrorCode}`);
      return;
    }
    if (disposed) {
      currentPhase = 'stopped';
      return;
    }
    credentials = resolved;
    const driver = deps.driver ?? new CliDshDriver();
    const store =
      deps.store ?? createFileCommandStore(path.join(path.dirname(filePath), 'commands.json'));
    daemon = new AgentDaemon({
      relayUrl: resolved.relayUrl,
      computerId: resolved.computerId,
      agentSecret: resolved.agentSecret,
      driver,
      store,
      agentVersion,
      computerName: computerNameOf(),
      dshVersion,
      capabilities,
      unsupportedCapabilities: unsupported,
      clock,
      logger,
      ...(deps.WebSocketImpl === undefined ? {} : { WebSocketImpl: deps.WebSocketImpl }),
      ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }),
    });
    daemon.start();
    currentPhase = 'running';
    logger.info?.('plugin-started');
  }

  function start(): Promise<void> {
    if (currentPhase === 'running' || currentPhase === 'starting') {
      return startPromise ?? Promise.resolve();
    }
    if (disposed) return Promise.resolve();
    disposed = false;
    currentPhase = 'starting';
    lastErrorCode = undefined;
    const run = initialize().catch((error: unknown) => {
      lastErrorCode = errorCodeOf(error);
      currentPhase = 'error';
    });
    startPromise = run;
    return run;
  }

  function stop(): Promise<void> {
    if (disposePromise !== undefined) return disposePromise;
    disposed = true;
    const pending = startPromise;
    const run = (async () => {
      if (pending !== undefined) await pending.catch(() => undefined);
      const active = daemon;
      daemon = undefined;
      if (active !== undefined) await active.stop().catch(() => undefined);
      startPromise = undefined;
      if (currentPhase !== 'unconfigured' && currentPhase !== 'needs_enroll') {
        currentPhase = 'stopped';
      }
      disposePromise = undefined;
      logger.info?.('plugin-stopped');
    })();
    disposePromise = run;
    return run;
  }

  async function ensureStarted(): Promise<void> {
    if (currentPhase === 'stopped') await start();
    else if (currentPhase === 'starting' && startPromise !== undefined) {
      await startPromise.catch(() => undefined);
    }
  }

  function failureResult(): HelmToolResult | undefined {
    if (currentPhase === 'unconfigured') return configStep(['relayUrl', 'enrollToken']);
    if (currentPhase === 'needs_enroll') return configStep(['enrollToken']);
    if (currentPhase === 'error') {
      return {
        ok: false,
        step: 'configure',
        message: CONFIGURE_MESSAGE,
        code: lastErrorCode ?? 'UNKNOWN',
      };
    }
    if (currentPhase === 'stopping' || currentPhase === 'stopped') {
      return {
        ok: false,
        step: 'configure',
        message: CONFIGURE_MESSAGE,
        code: 'NOT_RUNNING',
      };
    }
    return undefined;
  }

  async function pair(): Promise<HelmToolResult> {
    try {
      await ensureStarted();
      const failure = failureResult();
      if (failure !== undefined) return failure;
      if (daemon === undefined || credentials === undefined) {
        return { ok: false, step: 'configure', message: CONFIGURE_MESSAGE, code: 'NOT_RUNNING' };
      }
      const result = await postJson(`${credentials.relayUrl}/api/agent/pairing-codes`, {
        authorization: `Bearer ${credentials.agentSecret}`,
      });
      if (!result.ok) {
        return { ok: false, step: 'pair', message: '生成配对码失败，请稍后重试', code: result.code };
      }
      const { code, expiresAt, pairUrl } = result.body;
      if (
        typeof code !== 'string' ||
        typeof expiresAt !== 'string' ||
        typeof pairUrl !== 'string' ||
        code.length === 0 ||
        pairUrl.length === 0 ||
        expiresAt.length === 0
      ) {
        return {
          ok: false,
          step: 'pair',
          message: '生成配对码失败，请稍后重试',
          code: 'RELAY_RESPONSE_INVALID',
        };
      }
      const pairing: PairingResponse = { code, expiresAt, pairUrl };
      return {
        ok: true,
        code: pairing.code,
        pairUrl: pairing.pairUrl,
        expiresAt: pairing.expiresAt,
        instructions:
          '请在手机上的掌舵 App 中打开“配对”，输入上面的配对码（或点开配对链接）；配对码 5 分钟内有效且只能使用一次。不要把配对码发给他人。',
      };
    } catch (error) {
      return { ok: false, step: 'pair', message: '生成配对码失败，请稍后重试', code: errorCodeOf(error) };
    }
  }

  async function status(): Promise<HelmToolResult> {
    try {
      await ensureStarted();
      const origin = relayUrl === undefined ? null : relayOriginOf(relayUrl);
      const base = {
        configured: relayUrl !== undefined,
        connected: false,
        computerName: computerNameOf(),
        relayOrigin: origin,
        capabilities: [...capabilities],
        unsupported: [...unsupported],
      };
      if (currentPhase === 'unconfigured') return configStep(['relayUrl', 'enrollToken']);
      if (currentPhase === 'needs_enroll') return configStep(['enrollToken']);
      if (currentPhase === 'error') {
        return {
          ok: false,
          step: 'configure',
          message: CONFIGURE_MESSAGE,
          code: lastErrorCode ?? 'UNKNOWN',
          ...base,
          configured: relayUrl !== undefined,
        };
      }
      const state = daemon?.currentState() ?? 'stopped';
      return {
        ok: true,
        ...base,
        state,
        connected: state === 'ready',
      };
    } catch (error) {
      return {
        ok: false,
        step: 'configure',
        message: CONFIGURE_MESSAGE,
        code: errorCodeOf(error),
      };
    }
  }

  return {
    start,
    stop,
    phase: () => currentPhase,
    pair,
    status,
  };
}

/* -------------------------------------------------------------------------- */
/* Tool registration                                                           */
/* -------------------------------------------------------------------------- */

export interface HelmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): unknown;
  };
  execute(input?: unknown): Promise<HelmToolResult>;
}

export function buildToolDefinitions(runtime: HelmPluginRuntime): HelmToolDefinition[] {
  const emptyParameters = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
  const renderJson = (_args: unknown, value: unknown) => [
    { type: 'text', text: JSON.stringify(value, null, 2) },
  ];
  return [
    {
      name: 'helm_pair',
      description:
        '生成掌舵（Helm）的一次性配对码（5 分钟有效），用于在手机 App 中配对这台电脑。只返回配对码、配对链接与过期时间，不包含任何密钥。',
      parameters: emptyParameters,
      output: { schema: { type: 'object' }, render: renderJson },
      execute: () => runtime.pair(),
    },
    {
      name: 'helm_status',
      description:
        '查看掌舵（Helm）远程控制插件的连接状态、电脑名、relay 域名与支持的驱动能力；不会返回任何令牌、密钥或本机路径。',
      parameters: emptyParameters,
      output: { schema: { type: 'object' }, render: renderJson },
      execute: () => runtime.status(),
    },
  ];
}

interface ToolRegistryLike {
  register?: (...args: unknown[]) => unknown;
}

export interface PluginContextLike {
  tools?: ToolRegistryLike;
  effect?: (callback: () => void | (() => void)) => unknown;
  on?: (event: string, listener: () => void) => unknown;
  logger?: AgentLogger;
  [key: string]: unknown;
}

function registerTool(ctx: PluginContextLike, definition: HelmToolDefinition): void {
  const registry = ctx.tools;
  const register = registry?.register;
  if (typeof register !== 'function') return;
  try {
    if (register.length >= 2) {
      register.call(registry, definition.name, definition);
    } else {
      register.call(registry, definition);
    }
  } catch (error) {
    ctx.logger?.warn?.(`tool-register-failed:${definition.name}:${errorCodeOf(error)}`);
    console.error(`[dsh-helm] tool registration failed: ${definition.name}:${errorCodeOf(error)}`);
  }
}

function registerTools(ctx: PluginContextLike, runtime: HelmPluginRuntime): void {
  for (const definition of buildToolDefinitions(runtime)) registerTool(ctx, definition);
}

/**
 * DSH plugin entry. Registers `helm_pair` and `helm_status`; when `autoStart`
 * is enabled the daemon starts in the background inside `ctx.effect` and is
 * stopped gracefully when the effect is disposed. Never throws on missing
 * config: tools report the configuration steps instead.
 */
export function apply(ctx: PluginContextLike, rawConfig?: HelmPluginConfig): HelmPluginRuntime {
  const config: HelmPluginConfig = isRecord(rawConfig) ? (rawConfig as HelmPluginConfig) : {};
  console.error(`[dsh-helm] apply tools=${typeof ctx.tools?.register}`);
  const logger = ctx.logger;
  const runtime = createPluginRuntime(config, logger === undefined ? {} : { logger });
  registerTools(ctx, runtime);

  const startIt = (): void => {
    void runtime.start();
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      if (config.autoStart === true) startIt();
      return () => {
        void runtime.stop();
      };
    });
  }
  return runtime;
}

