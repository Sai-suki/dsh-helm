import { WebSocket as WsWebSocket } from 'ws';
import type {
  AgentEventMessage, AgentStateMessage, ApiError, Computer, DshInfo,
  RpcRequest, RpcResult, SessionDetail, SessionSummary, Workspace,
} from '@helm/shared';
import { MemoryCommandResultStore, type CommandResultStore } from './command-store.js';
import type { DshDriver } from './driver.js';
import { RpcExecutor } from './rpc-executor.js';

export type AgentDaemonState =
  'idle' | 'connecting' | 'reconnecting' | 'ready' | 'disconnected' | 'stopped';

export interface AgentLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

type SocketListener = (...args: unknown[]) => void;

/** Minimal structural view of `ws` so callers can inject a fake socket. */
export interface AgentSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: SocketListener): void;
  removeListener(event: string, listener: SocketListener): void;
}

export type AgentWebSocketConstructor = new (
  url: string, options: { headers: Record<string, string> },
) => AgentSocketLike;

export type AgentClock = () => string | number | Date;

export interface AgentDaemonOptions {
  relayUrl: string;
  computerId: string;
  agentSecret: string;
  driver: DshDriver;
  store?: CommandResultStore;
  WebSocketImpl?: AgentWebSocketConstructor;
  clock?: AgentClock;
  random?: () => number;
  pollMs?: number;
  reconnectBaseMs?: number;
  logger?: AgentLogger;
  agentVersion?: string;
  computerName?: string;
  dshVersion?: string;
  /** Capabilities advertised in the WS hello; defaults to an empty list. */
  capabilities?: readonly string[];
  /** Capabilities the driver explicitly reports as unsupported. */
  unsupportedCapabilities?: readonly string[];
}

const OPEN = 1;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 15_000;
const INACTIVITY_MS = 45_000;
const CLOSE_WAIT_MS = 1_000;
const MAX_BACKOFF_EXPONENT = 8;
const DEFAULT_POLL_MS = 2_000;
const ACTIVE_POLL_MS = 300;
const WRITE_FAST_WINDOW_MS = 30_000;
const MUTATING_ACTIONS = new Set([
  'sync',
  'send_message',
  'create_workspace',
  'create_session',
  'cancel_run',
  'answer_questions',
  'rename_session',
]);
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const PROTOCOL_VERSION = '1';
const TIMER_NAMES = ['poll', 'handshake', 'inactivity', 'reconnect'] as const;

type TimerName = (typeof TIMER_NAMES)[number];
type Timer = ReturnType<typeof setTimeout>;
type Settled<T> = PromiseSettledResult<T>;
interface SessionTrack { digest: string; sequence: number }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function apiError(code: string, message: string, retryable = false): ApiError {
  return { code, message, retryable };
}
/** Log-safe identifier: an error code when present, otherwise the error class name. */
function errorCodeOf(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  return error instanceof Error ? error.name : 'UNKNOWN';
}
function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Relay URL reduced to ws(s) origin + `/ws/agent?computerId=…`; credentials dropped. */
export function buildAgentSocketUrl(relayUrl: string, computerId: string): string {
  const parsed = new URL(relayUrl);
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  if (!secure && parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') {
    throw new Error('UNSUPPORTED_RELAY_URL');
  }
  parsed.protocol = secure ? 'wss:' : 'ws:';
  parsed.username = '';
  parsed.password = '';
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/ws/agent`;
  parsed.search = `computerId=${encodeURIComponent(computerId)}`;
  parsed.hash = '';
  return parsed.toString();
}

/** Identity/timing digest: only these session fields trigger an event. */
function summaryDigest(s: SessionSummary): string {
  return JSON.stringify([s.title, s.workspace.id, s.workspace.name, s.status, s.updatedAt,
    s.lastActivity, s.sequence]);
}

function messageTextOf(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Buffer) return raw.toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  const parts = Array.isArray(raw) ? raw : undefined;
  if (parts === undefined || !parts.every((p): p is Buffer => p instanceof Buffer)) {
    return undefined;
  }
  return Buffer.concat(parts).toString('utf8');
}

/**
 * Per-computer WebSocket loop: hello handshake, polled snapshot publication,
 * RPC delegation, heartbeats and reconnect. All state is instance-local.
 */
export class AgentDaemon {
  private readonly o: AgentDaemonOptions;
  private readonly driver: DshDriver;
  private readonly executor: RpcExecutor;
  private readonly socketImpl: AgentWebSocketConstructor;
  private readonly clock: AgentClock;
  private readonly random: () => number;
  private readonly logger: AgentLogger;
  private readonly pollMs: number;
  private readonly reconnectBaseMs: number;
  private readonly computerId: string;
  private readonly tracks = new Map<string, SessionTrack>();
  private readonly timers = new Map<TimerName, Timer>();

  private state: AgentDaemonState = 'idle';
  private started = false;
  private ready = false;
  private polling = false;
  private attempt = 0;
  private socket: AgentSocketLike | undefined;
  private listeners: Array<[string, SocketListener]> = [];
  private heart: Timer | undefined;
  private lastWorkspaces: Workspace[] = [];
  private lastSessions: SessionSummary[] = [];
  private fastPollUntil = 0;
  private sawActiveDuringFastPoll = false;

  constructor(options: AgentDaemonOptions) {
    this.o = options;
    this.driver = options.driver;
    this.computerId = options.computerId;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.random = options.random ?? Math.random;
    this.pollMs = positiveOr(options.pollMs, DEFAULT_POLL_MS);
    this.reconnectBaseMs = positiveOr(options.reconnectBaseMs, DEFAULT_BACKOFF_BASE_MS);
    this.logger = options.logger ?? {};
    this.socketImpl = options.WebSocketImpl ?? (WsWebSocket as unknown as AgentWebSocketConstructor);
    this.executor = new RpcExecutor({
      driver: options.driver,
      store: options.store ?? new MemoryCommandResultStore(),
      clock: () => this.now(),
    });
  }

  /** Idempotent while running; a stopped daemon may be started again. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.attempt = 0;
    this.connect();
  }

  /** Clears timers, heartbeats and the socket, then waits for the close. */
  async stop(): Promise<void> {
    this.started = false;
    this.ready = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    this.setState('stopped');
    if (socket !== undefined) await this.closeSocket(socket);
  }

  currentState(): AgentDaemonState {
    return this.state;
  }

  private now(): string {
    const v = this.clock();
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return new Date(v).toISOString();
    return v instanceof Date ? v.toISOString() : new Date().toISOString();
  }

  private setState(next: AgentDaemonState): void {
    if (this.state === next) return;
    this.state = next;
    this.logger.info?.(`state:${next}`);
  }

  private arm(name: TimerName, ms: number, run: () => void): void {
    this.clear(name);
    this.timers.set(name, setTimeout(run, ms));
  }

  private clear(name: TimerName): void {
    const timer = this.timers.get(name);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(name);
  }

  private clearTimers(): void {
    for (const name of TIMER_NAMES) this.clear(name);
    if (this.heart !== undefined) clearInterval(this.heart);
    this.heart = undefined;
  }

  private connect(): void {
    if (!this.started) return;
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let socket: AgentSocketLike;
    try {
      const url = buildAgentSocketUrl(this.o.relayUrl, this.computerId);
      // The secret travels only in handshake headers, never in the URL.
      socket = new this.socketImpl(url, {
        headers: { Authorization: `Bearer ${this.o.agentSecret}` },
      });
    } catch (error) {
      this.logger.error?.(`connect:${errorCodeOf(error)}`);
      this.handleDisconnect();
      return;
    }
    this.socket = socket;
    this.ready = false;
    this.listeners = [];
    this.bind(socket, 'open', () => this.onOpen(socket));
    this.bind(socket, 'message', (data: unknown) => this.onMessage(socket, data));
    this.bind(socket, 'close', (code: unknown) => this.onClose(socket, code));
    this.bind(socket, 'error', (error: unknown) => {
      if (this.socket === socket) this.logger.warn?.(`socket:${errorCodeOf(error)}`);
    });
    this.armInactivity(socket);
  }

  private bind(socket: AgentSocketLike, event: string, listener: SocketListener): void {
    this.listeners.push([event, listener]);
    socket.on(event, listener);
  }

  /** Listeners go before `.close()` so an old socket can never touch new state. */
  private detach(socket: AgentSocketLike): void {
    for (const [event, listener] of this.listeners) {
      try { socket.removeListener(event, listener); } catch { /* already detached */ }
    }
    this.listeners = [];
  }

  private closeSocket(socket: AgentSocketLike): Promise<void> {
    this.detach(socket);
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(() => {
        try { socket.terminate(); } catch { /* already closed */ }
        finish();
      }, CLOSE_WAIT_MS);
      try { socket.on('close', () => finish()); } catch { /* transport gone */ }
      // Listeners were detached above; absorb late transport errors so a
      // closing socket can never surface as an unhandled 'error' event.
      try { socket.on('error', () => finish()); } catch { /* transport gone */ }
      if (socket.readyState !== OPEN) {
        try { socket.terminate(); } catch { /* already closed */ }
        return finish();
      }
      try { socket.close(1000, 'shutdown'); } catch { finish(); }
    });
  }

  /** Drops the current socket and, when asked, schedules a reconnect. */
  private dropSocket(reasonCode: string, reconnect: boolean): void {
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    if (socket !== undefined) void this.closeSocket(socket).catch(() => undefined);
    if (reconnect) this.handleDisconnect(reasonCode);
  }

  private handleDisconnect(reasonCode?: string): void {
    this.clearTimers();
    this.ready = false;
    if (reasonCode !== undefined) this.logger.warn?.(`disconnect:${reasonCode}`);
    if (!this.started) return;
    this.setState('disconnected');
    this.scheduleReconnect();
  }

  /** Exponential backoff with ±20% jitter; stops once `stop()` has run. */
  private scheduleReconnect(): void {
    if (!this.started || this.timers.has('reconnect')) return;
    const sample = Math.min(1, Math.max(0, this.random()));
    const exponent = Math.min(this.attempt, MAX_BACKOFF_EXPONENT);
    const delay = Math.round(this.reconnectBaseMs * 2 ** exponent * (0.8 + sample * 0.4));
    this.attempt += 1;
    this.arm('reconnect', delay, () => {
      this.timers.delete('reconnect');
      this.connect();
    });
  }

  /** Sends only on an OPEN socket; a failing send is treated as a disconnect. */
  private send(socket: AgentSocketLike, payload: unknown): boolean {
    if (this.socket !== socket || socket.readyState !== OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      this.logger.warn?.(`send:${errorCodeOf(error)}`);
      this.dropSocket('SEND_FAILED', true);
      return false;
    }
  }

  private onOpen(socket: AgentSocketLike): void {
    if (this.socket !== socket || !this.started) return;
    this.touchInactivity(socket);
    const hello = {
      type: 'hello' as const,
      agentVersion: this.o.agentVersion ?? '0.0.0',
      dshVersion: this.o.dshVersion ?? 'unknown',
      protocolVersion: Number(PROTOCOL_VERSION),
      capabilities: [...(this.o.capabilities ?? [])],
      ...(this.o.unsupportedCapabilities === undefined
        ? {}
        : { unsupportedCapabilities: [...this.o.unsupportedCapabilities] }),
    };
    if (!this.send(socket, hello)) return;
    this.arm('handshake', HANDSHAKE_TIMEOUT_MS, () => {
      this.timers.delete('handshake');
      if (this.socket !== socket || !this.started || this.ready) return;
      this.logger.warn?.('handshake:TIMEOUT');
      this.dropSocket('HANDSHAKE_TIMEOUT', true);
    });
  }

  private onMessage(socket: AgentSocketLike, raw: unknown): void {
    if (this.socket !== socket || !this.started) return;
    this.touchInactivity(socket);
    this.handleMessage(raw);
  }

  private onClose(socket: AgentSocketLike, code: unknown): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.ready = false;
    this.detach(socket);
    this.clearTimers();
    if (!this.started) return;
    const suffix = typeof code === 'number' ? String(code) : 'unknown';
    this.logger.warn?.(`disconnect:${suffix}`);
    this.setState('disconnected');
    this.scheduleReconnect();
  }

  private handleMessage(raw: unknown): void {
    const text = messageTextOf(raw);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
    if (!this.ready) {
      if (parsed.type === 'hello.ack') this.handleHelloAck(parsed);
      return;
    }
    switch (parsed.type) {
      case 'rpc':
        this.handleRpc(parsed);
        break;
      case 'ping': {
        const socket = this.socket;
        if (socket !== undefined) {
          this.send(socket, { type: 'pong', at: this.now() });
        }
        break;
      }
      case 'pong':
      default:
        break;
    }
  }

  private handleHelloAck(msg: Record<string, unknown>): void {
    const socket = this.socket;
    if (socket === undefined || !this.started) return;
    const accepted = msg.accepted === true;
    const versionMatches = msg.protocolVersion === Number(PROTOCOL_VERSION);
    if (!accepted || !versionMatches) {
      this.logger.warn?.('handshake:REJECTED');
      this.dropSocket('HANDSHAKE_REJECTED', true);
      return;
    }
    this.clear('handshake');
    this.ready = true;
    this.attempt = 0;
    this.setState('ready');
    this.startHeartbeat(socket);
    void this.pollState();
  }

  private handleRpc(msg: Record<string, unknown>): void {
    const socket = this.socket;
    if (socket === undefined || !this.started || !this.ready) return;
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const commandId = typeof msg.commandId === 'string' ? msg.commandId : '';
    const request = msg as unknown as RpcRequest;
    if (MUTATING_ACTIONS.has(request.action)) this.expeditePolling();
    void this.executor.execute(request).then((result) => {
      if (!this.started || !this.ready || this.socket !== socket) return;
      this.send(socket, result);
    }).catch(() => {
      if (!this.started || !this.ready || this.socket !== socket) return;
      const failure: RpcResult = {
        type: 'rpc.result',
        requestId,
        commandId,
        ok: false,
        error: apiError('RPC_OUTCOME_UNCERTAIN', '命令执行结果不确定，请刷新后查询'),
      };
      this.send(socket, failure);
    });
  }

  /** 写命令刚进入电脑端时立即拉一次状态，并在最多 30 秒内以 300ms 节奏等待回复。 */
  private expeditePolling(): void {
    this.fastPollUntil = Date.now() + WRITE_FAST_WINDOW_MS;
    this.sawActiveDuringFastPoll = false;
    if (!this.started || !this.ready || this.socket === undefined || this.polling) return;
    this.clear('poll');
    void this.pollState();
  }

  private async pollState(): Promise<void> {
    if (!this.started || !this.ready || this.polling) return;
    const socket = this.socket;
    if (socket === undefined) return;
    this.polling = true;
    try {
      const [healthResult, workspacesResult, sessionsResult]: [
        Settled<DshInfo>,
        Settled<Workspace[]>,
        Settled<SessionSummary[]>,
      ] = await Promise.allSettled([
        Promise.resolve().then(() => this.driver.health()),
        Promise.resolve().then(() => this.driver.listWorkspaces()),
        Promise.resolve().then(() => this.driver.listSessions()),
      ]);
      if (!this.started || !this.ready || this.socket !== socket) return;

      const failed =
        healthResult.status === 'rejected' ||
        workspacesResult.status === 'rejected' ||
        sessionsResult.status === 'rejected';
      const health: DshInfo = !failed && healthResult.status === 'fulfilled'
        ? {
            status: healthResult.value.status,
            ...(healthResult.value.version === undefined
              ? {}
              : { version: healthResult.value.version }),
          }
        : { status: 'unavailable' };
      const workspaces =
        workspacesResult.status === 'fulfilled' ? workspacesResult.value : this.lastWorkspaces;
      const sessions =
        sessionsResult.status === 'fulfilled' ? sessionsResult.value : this.lastSessions;

      const at = this.now();
      const computer: Computer = {
        id: this.computerId,
        name: this.o.computerName ?? this.computerId,
        status: 'online',
        lastSeenAt: at,
        lastSyncedAt: at,
        agentVersion: this.o.agentVersion ?? '0.0.0',
        dsh: health,
      };
      const message: AgentStateMessage = {
        type: 'state',
        computer,
        workspaces,
        sessions,
      };
      if (!this.send(socket, message)) return;
      this.lastWorkspaces = workspaces;
      this.lastSessions = sessions;
      await this.publishSessionUpdates(socket, sessions);
    } catch (error) {
      this.logger.warn?.(`poll:${errorCodeOf(error)}`);
    } finally {
      this.polling = false;
      if (this.started && this.ready && this.socket === socket) {
        // 模型运行期间用更密的轮询捕捉最终消息；空闲时维持较低频率。
        const hasActiveRun = this.lastSessions.some((session) =>
          session.status === 'running' ||
          session.status === 'waiting_input',
        );
        if (hasActiveRun) this.sawActiveDuringFastPoll = true;
        if (!hasActiveRun && this.sawActiveDuringFastPoll) {
          this.fastPollUntil = 0;
          this.sawActiveDuringFastPoll = false;
        }
        const fast = hasActiveRun || Date.now() < this.fastPollUntil;
        const nextPollMs = fast ? Math.min(this.pollMs, ACTIVE_POLL_MS) : this.pollMs;
        this.arm('poll', nextPollMs, () => {
          this.timers.delete('poll');
          void this.pollState();
        });
      }
    }
  }

  private async publishSessionUpdates(
    socket: AgentSocketLike,
    sessions: SessionSummary[],
  ): Promise<void> {
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.id);
      const digest = summaryDigest(session);
      const track = this.tracks.get(session.id);
      if (track !== undefined && track.digest === digest) continue;
      const sequence = track === undefined ? session.sequence : track.sequence + 1;
      let detail: SessionDetail;
      try {
        detail = await this.driver.readSession(session.id);
      } catch (error) {
        if (!this.started || !this.ready || this.socket !== socket) return;
        this.logger.warn?.(`detail:${errorCodeOf(error)}`);
        continue;
      }
      if (!this.started || !this.ready || this.socket !== socket) return;
      const event: AgentEventMessage = {
        type: 'event',
        sessionId: session.id,
        sequence,
        event: { type: 'session.updated', detail },
      };
      if (!this.send(socket, event)) return;
      this.tracks.set(session.id, { digest, sequence });
    }
    for (const id of this.tracks.keys()) {
      if (!seen.has(id)) this.tracks.delete(id);
    }
  }

  private touchInactivity(socket: AgentSocketLike): void {
    if (this.socket !== socket || !this.started) return;
    this.arm('inactivity', INACTIVITY_MS, () => {
      this.timers.delete('inactivity');
      if (this.socket !== socket || !this.started) return;
      this.logger.warn?.('inactivity:TIMEOUT');
      this.dropSocket('INACTIVITY_TIMEOUT', true);
    });
  }

  private armInactivity(socket: AgentSocketLike): void {
    this.touchInactivity(socket);
  }

  private startHeartbeat(socket: AgentSocketLike): void {
    if (this.heart !== undefined) {
      clearInterval(this.heart);
      this.heart = undefined;
    }
    const beat = (): void => {
      if (this.socket !== socket || !this.started || !this.ready) {
        if (this.heart !== undefined) clearInterval(this.heart);
        this.heart = undefined;
        return;
      }
      this.send(socket, { type: 'ping', at: this.now() });
    };
    this.heart = setInterval(beat, HEARTBEAT_MS);
  }
}
