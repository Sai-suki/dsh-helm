import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { FastifyInstance } from 'fastify';
import {
  isTerminalCommandState,
  type AgentAction,
  type ApiError,
  type Command,
  type CommandFailure,
  type CommandState,
  type Computer,
  type ComputerStatus,
  type ComputerUpdatedMessage,
  type DshStatus,
  type IsoDateTime,
  type MobileServerMessage,
  type RealtimeTicketResponse,
  type RpcRequest,
  type SessionDetail,
  type SessionEventMessage,
  type SessionSummary,
  type SessionUpsertedMessage,
  type SnapshotMessage,
  type SyncStateMessage,
  type Workspace,
} from '@helm/shared';
import type { RelayConfig } from './config.js';
import type { RelayDatabase } from './db.js';
import { RelayError, unauthenticated } from './errors.js';
import type { IdentityRepository, Principal } from './repositories.js';
import { randomId, randomToken, sha256Hex } from './security.js';
import { addSecondsIso, canonicalJson, nowIso } from './time.js';

const WS_OPEN = WebSocket.OPEN;
const PROTOCOL_VERSION = 1;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_INACTIVITY_MS = 45_000;
const DEFAULT_TICKET_TTL_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_SOCKET_PAYLOAD = 256 * 1024;
const MAX_EVENT_BATCH = 500;
const DEFAULT_SESSION_PAGE_SIZE = 20;
const COMMAND_TRANSITIONS: Readonly<Record<CommandState, readonly CommandState[]>> = {
  queued: ['delivered', 'applying', 'rejected', 'uncertain'],
  delivered: ['applying', 'rejected', 'uncertain'],
  applying: ['applied', 'rejected', 'uncertain'],
  applied: [],
  rejected: [],
  uncertain: ['applied', 'rejected'],
};
const DRIVER_ERROR_CODES = new Set([
  'DSH_UNAVAILABLE',
  'DSH_UNSUPPORTED',
  'NOT_FOUND',
  'CONFLICT',
  'VALIDATION',
  'DSH_TIMEOUT',
  'UNKNOWN_ACTION',
  'INVALID_REQUEST',
]);

interface ComputerRow {
  id: string;
  name: string;
  agent_secret_hash: string;
  agent_version: string;
  dsh_version: string;
  capabilities_json: string;
  unsupported_capabilities_json: string;
  status: string;
  dsh_status: string;
  last_seen_at: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CommandRow {
  id: string;
  computer_id: string;
  device_id: string | null;
  action: string;
  target_id: string | null;
  session_id: string | null;
  state: string;
  client_message_id: string;
  payload_json: string;
  failure_json: string | null;
  created_at: string;
  updated_at: string;
  result_json?: string | null;
}

interface SessionRow {
  computer_id: string;
  session_id: string;
  summary_json: string;
  detail_json: string | null;
  sequence: number;
  updated_at: string;
}

interface EventRow {
  id: number;
  session_id: string;
  sequence: number;
  event_json: string;
  created_at: string;
}

interface TicketRecord {
  sessionId: string;
  deviceId: string;
  computerId: string;
  expiresAtMs: number;
}

interface AgentConnection {
  socket: WebSocket;
  computerId: string;
  ready: boolean;
  lastActivity: number;
  handshakeTimer: NodeJS.Timeout | undefined;
}

interface MobileConnection {
  socket: WebSocket;
  computerId: string;
  sessionId: string;
  deviceId: string;
  lastActivity: number;
}

interface PendingCommand {
  computerId: string;
  commandId: string;
  requestId: string;
}

export interface RuntimeOptions {
  readonly now?: () => Date;
  readonly heartbeatIntervalMs?: number;
  readonly inactivityTimeoutMs?: number;
  readonly ticketTtlMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly eventRetentionCount?: number;
}

export interface RuntimeDependencies {
  readonly app: FastifyInstance;
  readonly config: RelayConfig;
  readonly db: RelayDatabase;
  readonly identities: IdentityRepository;
  readonly options?: RuntimeOptions;
}

export interface SessionDetailView extends SessionDetail {
  stale: boolean;
}

export interface SessionListPage {
  items: SessionSummary[];
  nextCursor?: string;
  syncedAt?: IsoDateTime;
  stale: boolean;
}

export interface WorkspaceListPage {
  items: Workspace[];
  syncedAt?: IsoDateTime;
  stale: boolean;
}

export interface EventsPage {
  items: Array<{
    id: number;
    sessionId: string;
    sequence: number;
    event: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface EnqueueCommandInput {
  readonly computerId: string;
  readonly deviceId: string;
  readonly action: AgentAction;
  readonly targetId?: string;
  readonly sessionId?: string;
  readonly clientMessageId: string;
  readonly payload: unknown;
  readonly initialState?: CommandState;
}

export class Runtime {
  private readonly app: FastifyInstance;
  private readonly db: RelayDatabase;
  private readonly identities: IdentityRepository;
  private readonly now: () => Date;
  private readonly heartbeatIntervalMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly ticketTtlMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly eventRetentionCount: number;
  private readonly wss: WebSocketServer;
  private readonly agents = new Map<string, AgentConnection>();
  private readonly mobiles = new Map<string, Set<MobileConnection>>();
  private readonly tickets = new Map<string, TicketRecord>();
  private readonly pendingByRequest = new Map<string, PendingCommand>();
  private readonly pendingByCommand = new Map<string, string>();
  private readonly sockets = new Set<WebSocket>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private upgradeListener:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | undefined;
  private stopped = false;

  constructor(deps: RuntimeDependencies) {
    this.app = deps.app;
    this.db = deps.db;
    this.identities = deps.identities;
    this.now = deps.options?.now ?? (() => new Date());
    this.heartbeatIntervalMs = deps.options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.inactivityTimeoutMs = deps.options?.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_MS;
    this.ticketTtlMs = deps.options?.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.handshakeTimeoutMs = deps.options?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.eventRetentionCount = deps.options?.eventRetentionCount ?? 1000;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_PAYLOAD });
  }

  start(): void {
    if (this.stopped || this.upgradeListener !== undefined) return;
    const listener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      this.handleUpgrade(req, socket, head);
    };
    this.upgradeListener = listener;
    this.app.server.on('upgrade', listener);
    this.sweepTimer = setInterval(() => this.sweep(), this.heartbeatIntervalMs);
    this.sweepTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.upgradeListener !== undefined) {
      this.app.server.off('upgrade', this.upgradeListener);
      this.upgradeListener = undefined;
    }
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const conn of this.agents.values()) {
      if (conn.handshakeTimer !== undefined) clearTimeout(conn.handshakeTimer);
    }
    for (const socket of this.sockets) {
      try {
        socket.terminate();
      } catch {
        // Socket is already gone.
      }
    }
    this.sockets.clear();
    this.agents.clear();
    this.mobiles.clear();
    this.pendingByRequest.clear();
    this.pendingByCommand.clear();
    this.tickets.clear();
    await new Promise<void>((resolve) => {
      try {
        this.wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  issueTicket(principal: Principal): RealtimeTicketResponse {
    const issuedAt = this.now();
    const expiresAtMs = issuedAt.getTime() + this.ticketTtlMs;
    const ticket = randomToken(32);
    this.tickets.set(sha256Hex(ticket), {
      sessionId: principal.sessionId,
      deviceId: principal.device.id,
      computerId: principal.computer.id,
      expiresAtMs,
    });
    return { ticket, expiresAt: addSecondsIso(nowIso(issuedAt), this.ticketTtlMs / 1000) };
  }

  authenticateMobile(ticket: string | undefined): {
    sessionId: string;
    deviceId: string;
    computerId: string;
    expiresAtMs: number;
  } {
    if (typeof ticket !== 'string' || ticket.length === 0) {
      throw unauthenticated('实时连接票据无效');
    }
    const key = sha256Hex(ticket);
    const record = this.tickets.get(key);
    if (record === undefined) throw unauthenticated('实时连接票据无效');
    this.tickets.delete(key);
    if (record.expiresAtMs <= this.now().getTime()) {
      throw unauthenticated('实时连接票据已过期');
    }
    if (!this.identities.isSessionActive(record.sessionId)) {
      throw unauthenticated('登录状态已失效');
    }
    return record;
  }

  snapshot(computerId: string): SnapshotMessage {
    const computer = this.readComputer(computerId);
    return {
      type: 'snapshot',
      computer,
      sessions: this.loadSessionSummaries(computerId),
    };
  }

  readComputer(computerId: string): Computer {
    const row = this.db.get<ComputerRow>(
      'SELECT * FROM computers WHERE id = ?',
      computerId,
    );
    if (!row) throw new RelayError(404, 'NOT_FOUND', '电脑不存在');
    return toComputer(row);
  }

  readWorkspaces(computerId: string): WorkspaceListPage {
    const row = this.requireComputerRow(computerId);
    const items = this.db
      .all<{ id: string; name: string }>(
        `SELECT id, name FROM workspaces
          WHERE computer_id = ?
          ORDER BY name ASC, id ASC`,
        computerId,
      )
      .map((workspace) => ({ id: workspace.id, name: workspace.name }));
    return {
      items,
      ...(row.last_synced_at !== null ? { syncedAt: row.last_synced_at } : {}),
      stale: row.status !== 'online',
    };
  }

  readSessions(
    computerId: string,
    options: { query?: string; cursor?: string; limit?: number } = {},
  ): SessionListPage {
    const row = this.requireComputerRow(computerId);
    const query = options.query?.trim().toLowerCase() ?? '';
    const filtered = this.loadSessionSummaries(computerId)
      .filter((session) => {
        if (query.length === 0) return true;
        return (
          session.title.toLowerCase().includes(query) ||
          session.lastActivity.toLowerCase().includes(query) ||
          session.workspace.name.toLowerCase().includes(query)
        );
      })
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          right.id.localeCompare(left.id),
      );

    let start = 0;
    if (options.cursor !== undefined) {
      const decoded = decodeCursor(options.cursor);
      if (decoded !== undefined) {
        const index = filtered.findIndex(
          (session) =>
            session.updatedAt < decoded[0] ||
            (session.updatedAt === decoded[0] && session.id < decoded[1]),
        );
        start = index < 0 ? filtered.length : index;
      }
    }

    const limit = Math.min(Math.max(options.limit ?? DEFAULT_SESSION_PAGE_SIZE, 1), 100);
    const page = filtered.slice(start, start + limit);
    const last = page[page.length - 1];
    const hasMore = start + limit < filtered.length;
    return {
      items: page,
      ...(hasMore && last !== undefined
        ? { nextCursor: encodeCursor(last.updatedAt, last.id) }
        : {}),
      ...(row.last_synced_at !== null ? { syncedAt: row.last_synced_at } : {}),
      stale: row.status !== 'online',
    };
  }

  readSession(computerId: string, sessionId: string): SessionDetailView {
    const computer = this.requireComputerRow(computerId);
    const row = this.db.get<SessionRow>(
      'SELECT * FROM session_snapshots WHERE computer_id = ? AND session_id = ?',
      computerId,
      sessionId,
    );
    if (!row || row.detail_json === null) {
      throw new RelayError(404, 'NOT_FOUND', '会话不存在');
    }
    try {
      const parsed: unknown = JSON.parse(row.detail_json);
      const record = asRecord(parsed);
      if (record === undefined || asRecord(record.summary) === undefined) {
        throw new Error('invalid detail');
      }
      const detail = record as unknown as SessionDetail;
      const sequence = typeof detail.sequence === 'number' ? detail.sequence : row.sequence;
      return { ...detail, sequence, stale: computer.status !== 'online' };
    } catch {
      throw new RelayError(404, 'NOT_FOUND', '会话不存在');
    }
  }

  readCommand(computerId: string, commandId: string): Command {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM commands WHERE id = ? AND computer_id = ?',
      commandId,
      computerId,
    );
    if (!row) throw new RelayError(404, 'NOT_FOUND', '指令不存在');
    return toCommand(row);
  }

  readEvents(computerId: string, after: number): EventsPage {
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new RelayError(400, 'INVALID_REQUEST', 'after 参数无效');
    }
    this.requireComputerRow(computerId);
    const floor = this.db.get<{ floor_id: number }>(
      'SELECT floor_id FROM event_floors WHERE computer_id = ?',
      computerId,
    );
    if (floor !== undefined && floor.floor_id > 0 && after < floor.floor_id - 1) {
      throw new RelayError(410, 'RESYNC_REQUIRED', '事件已超出保留期，请重新同步');
    }
    const rows = this.db.all<EventRow>(
      `SELECT id, session_id, sequence, event_json, created_at
         FROM events
        WHERE computer_id = ? AND id > ?
        ORDER BY id ASC
        LIMIT ?`,
      computerId,
      after,
      MAX_EVENT_BATCH,
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        sequence: row.sequence,
        event: asRecord(parseJsonValue(row.event_json)) ?? {},
        createdAt: row.created_at,
      })),
    };
  }

  isOnline(computerId: string): boolean {
    const conn = this.agents.get(computerId);
    return conn !== undefined && conn.ready && conn.socket.readyState === WS_OPEN;
  }

  /** Close realtime sockets bound to a revoked device without waiting for the next sweep. */
  disconnectDevice(deviceId: string): void {
    for (const connections of [...this.mobiles.values()]) {
      for (const mobile of [...connections]) {
        if (mobile.deviceId !== deviceId) continue;
        try {
          mobile.socket.close(4003, 'device revoked');
        } catch {
          // Socket is already gone.
        }
      }
    }
  }

  beginCommand(input: EnqueueCommandInput): Command {
    const conn = this.agents.get(input.computerId);
    if (conn === undefined || !conn.ready || conn.socket.readyState !== WS_OPEN) {
      throw new RelayError(409, 'COMPUTER_OFFLINE', '电脑当前离线，请稍后再试', true);
    }
    this.requireComputerRow(input.computerId);
    const timestamp = nowIso(this.now());
    const commandId = randomId('cmd');
    const state: CommandState = input.initialState ?? 'queued';
    this.db.run(
      `INSERT INTO commands (
         id, computer_id, device_id, action, target_id, session_id,
         state, client_message_id, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commandId,
      input.computerId,
      input.deviceId,
      input.action,
      input.targetId ?? null,
      input.sessionId ?? null,
      state,
      input.clientMessageId,
      canonicalJson(input.payload),
      timestamp,
      timestamp,
    );
    const queued = this.readCommand(input.computerId, commandId);
    this.broadcastCommand(input.computerId, queued);
    this.dispatchCommand(conn, commandId);
    return this.readCommand(input.computerId, commandId);
  }

  completeCommand(
    computerId: string,
    commandId: string,
    outcome: { ok: true; result: unknown } | { ok: false; error: ApiError },
  ): Command | undefined {
    if (outcome.ok) {
      const existing = this.db.get<CommandRow>(
        'SELECT * FROM commands WHERE id = ? AND computer_id = ?',
        commandId,
        computerId,
      );
      if (existing === undefined) return undefined;
      // A command already rejected by an earlier duplicate result must not be
      // rewritten into `applied`; only non-terminal/uncertain commands advance.
      if (existing.state === 'rejected') return toCommand(existing);
      const resultRecord = asRecord(outcome.result);
      const createdSessionId =
        typeof resultRecord?.sessionId === 'string' && resultRecord.sessionId.length > 0
          ? resultRecord.sessionId
          : undefined;
      const createdWorkspaceId =
        typeof resultRecord?.workspaceId === 'string' && resultRecord.workspaceId.length > 0
          ? resultRecord.workspaceId
          : undefined;
      const resultJson = sanitizeCommandResult(outcome.result);
      const timestamp = nowIso(this.now());
      this.db.run(
        `UPDATE commands
            SET session_id = COALESCE(?, session_id),
                target_id = COALESCE(target_id, ?, ?),
                result_json = ?,
                updated_at = ?
          WHERE id = ? AND computer_id = ?`,
        createdSessionId ?? null,
        createdSessionId ?? null,
        createdWorkspaceId ?? null,
        resultJson,
        timestamp,
        commandId,
        computerId,
      );
      this.transitionCommand(computerId, commandId, 'applying');
      return this.transitionCommand(computerId, commandId, 'applied');
    }
    const error = outcome.error;
    const code = typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR';
    if (!DRIVER_ERROR_CODES.has(code)) {
      return this.transitionCommand(computerId, commandId, 'uncertain');
    }
    const failure: CommandFailure = {
      code,
      message: typeof error.message === 'string' ? error.message : '指令执行失败',
      retryable: error.retryable === true,
    };
    return this.transitionCommand(computerId, commandId, 'rejected', failure);
  }

  private dispatchCommand(conn: AgentConnection, commandId: string): void {
    const row = this.db.get<CommandRow>('SELECT * FROM commands WHERE id = ?', commandId);
    if (row === undefined) return;
    const requestId = randomId('req');
    const request: RpcRequest = {
      type: 'rpc',
      requestId,
      commandId,
      action: row.action as AgentAction,
      payload: parseJsonValue(row.payload_json),
    };
    this.pendingByRequest.set(requestId, { computerId: row.computer_id, commandId, requestId });
    this.pendingByCommand.set(commandId, requestId);
    if (this.sendJson(conn.socket, request)) {
      this.transitionCommand(row.computer_id, commandId, 'delivered');
      return;
    }
    this.forgetPending(requestId, commandId);
    this.transitionCommand(row.computer_id, commandId, 'uncertain');
  }

  private forgetPending(requestId: string, commandId: string): void {
    this.pendingByRequest.delete(requestId);
    if (this.pendingByCommand.get(commandId) === requestId) {
      this.pendingByCommand.delete(commandId);
    }
  }

  private transitionCommand(
    computerId: string,
    commandId: string,
    next: CommandState,
    failure?: CommandFailure,
  ): Command | undefined {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM commands WHERE id = ? AND computer_id = ?',
      commandId,
      computerId,
    );
    if (row === undefined) return undefined;
    const current = row.state as CommandState;
    if (current === next || isTerminalCommandState(current)) return toCommand(row);
    if (!COMMAND_TRANSITIONS[current].includes(next)) return toCommand(row);
    const timestamp = nowIso(this.now());
    const failureJson = failure === undefined ? row.failure_json : JSON.stringify(failure);
    this.db.run(
      `UPDATE commands SET state = ?, failure_json = ?, updated_at = ? WHERE id = ? AND computer_id = ?`,
      next,
      failureJson,
      timestamp,
      commandId,
      computerId,
    );
    const updated = this.db.get<CommandRow>(
      'SELECT * FROM commands WHERE id = ? AND computer_id = ?',
      commandId,
      computerId,
    );
    if (updated === undefined) return undefined;
    const command = toCommand(updated);
    this.broadcastCommand(computerId, command);
    return command;
  }

  private sendJson(socket: WebSocket, payload: unknown): boolean {
    if (socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private broadcastToMobiles(computerId: string, message: MobileServerMessage): void {
    const connections = this.mobiles.get(computerId);
    if (connections === undefined) return;
    for (const mobile of connections) {
      this.sendJson(mobile.socket, message);
    }
  }

  private broadcastCommand(computerId: string, command: Command): void {
    this.broadcastToMobiles(computerId, { type: 'command.updated', command });
  }

  private broadcastComputer(computerId: string, computer: Computer): void {
    const message: ComputerUpdatedMessage = { type: 'computer.updated', computer };
    this.broadcastToMobiles(computerId, message);
  }

  private broadcastSessionUpserted(computerId: string, session: SessionSummary): void {
    const message: SessionUpsertedMessage = { type: 'session.upserted', session };
    this.broadcastToMobiles(computerId, message);
  }

  private broadcastSessionEvent(
    computerId: string,
    sessionId: string,
    sequence: number,
    event: SessionEventMessage['event'],
  ): void {
    const message: SessionEventMessage = { type: 'session.event', sessionId, sequence, event };
    this.broadcastToMobiles(computerId, message);
  }

  private broadcastSyncState(computerId: string, state: SyncStateMessage['state']): void {
    const message: SyncStateMessage = { type: 'sync.state', state };
    this.broadcastToMobiles(computerId, message);
  }

  private requireComputerRow(computerId: string): ComputerRow {
    const row = this.db.get<ComputerRow>('SELECT * FROM computers WHERE id = ?', computerId);
    if (row === undefined) throw new RelayError(404, 'NOT_FOUND', '电脑不存在');
    return row;
  }

  /** Highest stored event sequence per session, used as an agent restart floor. */
  loadSessionSequences(computerId: string): Record<string, number> {
    const rows = this.db.all<{ session_id: string; max_sequence: number }>(
      `SELECT session_id, MAX(sequence) AS max_sequence
         FROM events
        WHERE computer_id = ?
        GROUP BY session_id`,
      computerId,
    );
    const result: Record<string, number> = {};
    for (const row of rows) {
      if (typeof row.session_id === 'string' && Number.isSafeInteger(row.max_sequence)) {
        result[row.session_id] = row.max_sequence;
      }
    }
    return result;
  }

  private loadSessionSummaries(computerId: string): SessionSummary[] {
    const rows = this.db.all<SessionRow>(
      `SELECT * FROM session_snapshots
        WHERE computer_id = ?
        ORDER BY updated_at DESC, session_id ASC`,
      computerId,
    );
    const result: SessionSummary[] = [];
    for (const row of rows) {
      const value = asRecord(parseJsonValue(row.summary_json));
      if (value === undefined || typeof value.id !== 'string') continue;
      result.push(value as unknown as SessionSummary);
    }
    return result;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.stopped) {
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://relay.local');
    } catch {
      this.rejectUpgrade(socket, 400, '请求无效');
      return;
    }
    if (url.pathname === '/ws/agent') {
      const computerId = url.searchParams.get('computerId') ?? '';
      const authorization = req.headers['auth' + 'orization'];
      const match = typeof authorization === 'string' ? /^Bearer\s+(.+)$/i.exec(authorization) : null;
      const secret = match?.[1]?.trim() ?? '';
      if (computerId.length === 0 || secret.length === 0) {
        this.rejectUpgrade(socket, 401, '电脑凭据无效');
        return;
      }
      try {
        this.identities.authenticateAgent(computerId, secret);
      } catch {
        this.rejectUpgrade(socket, 401, '电脑凭据无效');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onAgentSocket(ws, computerId));
      return;
    }
    if (url.pathname === '/ws/mobile') {
      let auth: ReturnType<Runtime['authenticateMobile']>;
      try {
        auth = this.authenticateMobile(url.searchParams.get('ticket') ?? undefined);
      } catch {
        this.rejectUpgrade(socket, 401, '实时连接票据无效');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onMobileSocket(ws, auth));
      return;
    }
    this.rejectUpgrade(socket, 404, '资源不存在');
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
    const code =
      statusCode === 401 ? 'UNAUTHENTICATED' : statusCode === 404 ? 'NOT_FOUND' : 'INVALID_REQUEST';
    const body = JSON.stringify({ error: { code, message, retryable: false } });
    const statusText =
      statusCode === 401 ? 'Unauthorized' : statusCode === 404 ? 'Not Found' : 'Bad Request';
    try {
      socket.write(
        `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
          'Connection: close\r\nContent-Type: application/json; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    } catch {
      // Socket is already gone.
    }
    socket.destroy();
  }

  private onAgentSocket(socket: WebSocket, computerId: string): void {
    if (this.stopped) {
      socket.close(1001, 'shutting down');
      return;
    }
    const previous = this.agents.get(computerId);
    if (previous !== undefined && previous.socket !== socket) {
      if (previous.handshakeTimer !== undefined) clearTimeout(previous.handshakeTimer);
      this.markPendingUncertain(computerId);
      try {
        previous.socket.close(4001, 'replaced');
      } catch {
        // Socket is already gone.
      }
    }
    const conn: AgentConnection = {
      socket,
      computerId,
      ready: false,
      lastActivity: this.now().getTime(),
      handshakeTimer: undefined,
    };
    this.agents.set(computerId, conn);
    this.sockets.add(socket);
    socket.on('message', (raw: RawData) => this.handleAgentMessage(conn, raw));
    socket.on('close', () => this.handleAgentClose(conn));
    socket.on('error', () => {
      try {
        socket.terminate();
      } catch {
        // Socket is already gone.
      }
    });
    conn.handshakeTimer = setTimeout(() => {
      if (this.agents.get(computerId)?.socket !== socket || conn.ready) return;
      try {
        socket.close(4008, 'handshake timeout');
      } catch {
        // Socket is already gone.
      }
    }, this.handshakeTimeoutMs);
    conn.handshakeTimer.unref?.();
  }

  private handleAgentMessage(conn: AgentConnection, raw: RawData): void {
    const text = messageTextOf(raw);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (msg === undefined || typeof msg.type !== 'string') return;
    if (this.agents.get(conn.computerId)?.socket !== conn.socket) return;
    conn.lastActivity = this.now().getTime();
    if (!conn.ready) {
      if (msg.type === 'hello') this.handleAgentHello(conn, msg);
      return;
    }
    switch (msg.type) {
      case 'ping':
        this.sendJson(conn.socket, { type: 'pong', at: nowIso(this.now()) });
        break;
      case 'state':
        this.handleAgentState(conn, msg);
        break;
      case 'event':
        this.handleAgentEvent(conn, msg);
        break;
      case 'rpc.result':
        this.handleRpcResult(conn, msg);
        break;
      default:
        break;
    }
  }

  private handleAgentHello(conn: AgentConnection, msg: Record<string, unknown>): void {
    const protocolVersion = typeof msg.protocolVersion === 'number' ? msg.protocolVersion : 0;
    if (protocolVersion !== PROTOCOL_VERSION) {
      this.sendJson(conn.socket, {
        type: 'hello.ack',
        protocolVersion: PROTOCOL_VERSION,
        accepted: false,
        reason: 'UNSUPPORTED_PROTOCOL',
      });
      try {
        conn.socket.close(4002, 'unsupported protocol');
      } catch {
        // Socket is already gone.
      }
      return;
    }
    const agentVersion = typeof msg.agentVersion === 'string' ? msg.agentVersion.trim() : '';
    const dshVersion = typeof msg.dshVersion === 'string' ? msg.dshVersion.trim() : '';
    const declaredCapabilities = Array.isArray(msg.capabilities)
      ? msg.capabilities.filter((item): item is string => typeof item === 'string')
      : [];
    const unsupported = Array.isArray(msg.unsupportedCapabilities)
      ? msg.unsupportedCapabilities.filter((item): item is string => typeof item === 'string')
      : [];
    const unsupportedSet = new Set(unsupported);
    // Never advertise an action the driver itself declared unsupported.
    const capabilities = [
      ...new Set(declaredCapabilities.filter((item) => !unsupportedSet.has(item))),
    ];
    conn.ready = true;
    if (conn.handshakeTimer !== undefined) {
      clearTimeout(conn.handshakeTimer);
      conn.handshakeTimer = undefined;
    }
    const row = this.requireComputerRow(conn.computerId);
    const timestamp = nowIso(this.now());
    const dshReady = dshVersion.length > 0 && dshVersion !== 'unknown';
    const dshStatus: DshStatus = dshReady ? 'ready' : (row.dsh_status as DshStatus);
    this.db.run(
      `UPDATE computers
          SET status = 'online', agent_version = ?, dsh_version = ?, capabilities_json = ?,
              unsupported_capabilities_json = ?, dsh_status = ?, last_seen_at = ?, updated_at = ?
        WHERE id = ?`,
      agentVersion.length > 0 ? agentVersion : row.agent_version,
      dshVersion.length > 0 ? dshVersion : row.dsh_version,
      capabilities.length > 0
        ? JSON.stringify(capabilities)
        : unsupportedSet.size > 0
          ? JSON.stringify(
              parseCapabilityList(row.capabilities_json).filter(
                (item) => !unsupportedSet.has(item),
              ),
            )
          : row.capabilities_json,
      JSON.stringify([...unsupportedSet]),
      dshStatus,
      timestamp,
      timestamp,
      conn.computerId,
    );
    this.sendJson(conn.socket, {
      type: 'hello.ack',
      protocolVersion: PROTOCOL_VERSION,
      accepted: true,
      sessionSequences: this.loadSessionSequences(conn.computerId),
    });
    this.broadcastComputer(conn.computerId, this.readComputer(conn.computerId));
    this.broadcastSyncState(conn.computerId, 'syncing');
  }

  private handleAgentState(conn: AgentConnection, msg: Record<string, unknown>): void {
    const computerRecord = asRecord(msg.computer);
    const workspaces = Array.isArray(msg.workspaces)
      ? msg.workspaces.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
      : [];
    const sessions = Array.isArray(msg.sessions)
      ? msg.sessions.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
      : [];
    const row = this.requireComputerRow(conn.computerId);
    const timestamp = nowIso(this.now());
    const computer: Computer = {
      id: conn.computerId,
      name:
        typeof computerRecord?.name === 'string' && computerRecord.name.length > 0
          ? computerRecord.name
          : row.name,
      status: 'online',
      lastSeenAt: timestamp,
      lastSyncedAt: timestamp,
      agentVersion:
        typeof computerRecord?.agentVersion === 'string' && computerRecord.agentVersion.length > 0
          ? computerRecord.agentVersion
          : row.agent_version,
      dsh: parseDsh(computerRecord?.dsh, row.dsh_status),
    };
    const changedSessions: SessionSummary[] = [];
    this.db.transaction(() => {
      this.db.run(
        `UPDATE computers
            SET name = ?, status = 'online', dsh_status = ?, last_seen_at = ?,
                last_synced_at = ?, updated_at = ?
          WHERE id = ?`,
        computer.name,
        computer.dsh.status,
        timestamp,
        timestamp,
        timestamp,
        conn.computerId,
      );
      this.db.run('DELETE FROM workspaces WHERE computer_id = ?', conn.computerId);
      for (const workspace of workspaces) {
        const workspaceId = typeof workspace.id === 'string' ? workspace.id : '';
        if (workspaceId.length === 0) continue;
        this.db.run(
          `INSERT INTO workspaces (computer_id, id, name, updated_at) VALUES (?, ?, ?, ?)`,
          conn.computerId,
          workspaceId,
          typeof workspace.name === 'string' ? workspace.name : workspaceId,
          timestamp,
        );
      }
      for (const session of sessions) {
        if (typeof session.id !== 'string' || session.id.length === 0) continue;
        const incomingSequence =
          typeof session.sequence === 'number' &&
          Number.isSafeInteger(session.sequence) &&
          session.sequence >= 0
            ? session.sequence
            : 0;
        const updatedAt = typeof session.updatedAt === 'string' ? session.updatedAt : timestamp;
        const summary = { ...session, id: session.id, updatedAt } as unknown as SessionSummary;
        const summaryJson = canonicalJson(summary);
        const existing = this.db.get<SessionRow>(
          'SELECT * FROM session_snapshots WHERE computer_id = ? AND session_id = ?',
          conn.computerId,
          session.id,
        );
        const sequence =
          existing === undefined ? incomingSequence : Math.max(existing.sequence, incomingSequence);
        this.db.run(
          `INSERT INTO session_snapshots (computer_id, session_id, summary_json, detail_json, sequence, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT(computer_id, session_id) DO UPDATE SET
             summary_json = excluded.summary_json,
             sequence = excluded.sequence,
             updated_at = excluded.updated_at`,
          conn.computerId,
          session.id,
          summaryJson,
          sequence,
          updatedAt,
        );
        if (existing === undefined || existing.summary_json !== summaryJson) {
          changedSessions.push(summary);
        }
      }
    });
    this.broadcastComputer(conn.computerId, computer);
    for (const session of changedSessions) {
      this.broadcastSessionUpserted(conn.computerId, session);
    }
    this.broadcastSyncState(conn.computerId, 'synced');
  }

  private handleAgentEvent(conn: AgentConnection, msg: Record<string, unknown>): void {
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const sequence = typeof msg.sequence === 'number' ? msg.sequence : -1;
    const eventRecord = asRecord(msg.event);
    if (
      sessionId.length === 0 ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      eventRecord === undefined
    ) {
      return;
    }
    const timestamp = nowIso(this.now());
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO events (computer_id, session_id, sequence, event_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      conn.computerId,
      sessionId,
      sequence,
      canonicalJson(eventRecord),
      timestamp,
    );
    if (Number(inserted.changes) !== 1) return;
    this.pruneEvents(conn.computerId);

    const embedded = asRecord(eventRecord.session);
    if (embedded !== undefined && typeof embedded.id === 'string' && embedded.id.length > 0) {
      const updatedAt = typeof embedded.updatedAt === 'string' ? embedded.updatedAt : timestamp;
      const summary = { ...embedded, id: embedded.id, updatedAt } as unknown as SessionSummary;
      this.db.run(
        `INSERT INTO session_snapshots (computer_id, session_id, summary_json, detail_json, sequence, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?)
         ON CONFLICT(computer_id, session_id) DO UPDATE SET
           summary_json = excluded.summary_json,
           sequence = MAX(sequence, excluded.sequence),
           updated_at = excluded.updated_at`,
        conn.computerId,
        sessionId,
        canonicalJson(summary),
        sequence,
        updatedAt,
      );
      this.broadcastSessionUpserted(conn.computerId, summary);
    }
    const detailRecord = asRecord(eventRecord.detail);
    const detailSummary = asRecord(detailRecord?.summary);
    if (
      detailRecord !== undefined &&
      detailSummary !== undefined &&
      detailSummary.id === sessionId
    ) {
      const detailSequence =
        typeof detailRecord.sequence === 'number' &&
        Number.isSafeInteger(detailRecord.sequence) &&
        detailRecord.sequence >= 0
          ? detailRecord.sequence
          : sequence;
      const detailUpdatedAt =
        typeof detailSummary.updatedAt === 'string' ? detailSummary.updatedAt : timestamp;
      const summaryWithMeta = {
        ...detailSummary,
        id: sessionId,
        updatedAt: detailUpdatedAt,
      } as unknown as SessionSummary;
      this.db.run(
        `INSERT INTO session_snapshots (computer_id, session_id, summary_json, detail_json, sequence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(computer_id, session_id) DO UPDATE SET
           summary_json = excluded.summary_json,
           detail_json = excluded.detail_json,
           sequence = MAX(sequence, excluded.sequence),
           updated_at = excluded.updated_at`,
        conn.computerId,
        sessionId,
        canonicalJson(summaryWithMeta),
        canonicalJson(detailRecord),
        detailSequence,
        detailUpdatedAt,
      );
      if (embedded === undefined) {
        this.broadcastSessionUpserted(conn.computerId, summaryWithMeta);
      }
    }
    const event: SessionEventMessage['event'] = {
      ...eventRecord,
      type: typeof eventRecord.type === 'string' ? eventRecord.type : 'event',
    };
    this.broadcastSessionEvent(conn.computerId, sessionId, sequence, event);
  }

  private pruneEvents(computerId: string): void {
    if (this.eventRetentionCount <= 0) return;
    this.db.run(
      `DELETE FROM events
        WHERE computer_id = ?
          AND id NOT IN (
            SELECT id FROM events WHERE computer_id = ? ORDER BY id DESC LIMIT ?
          )`,
      computerId,
      computerId,
      this.eventRetentionCount,
    );
    const oldest = this.db.get<{ id: number | null }>(
      'SELECT MIN(id) AS id FROM events WHERE computer_id = ?',
      computerId,
    );
    if (oldest?.id !== null && oldest?.id !== undefined) {
      this.db.run(
        `INSERT INTO event_floors (computer_id, floor_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(computer_id) DO UPDATE SET
           floor_id = excluded.floor_id,
           updated_at = excluded.updated_at`,
        computerId,
        oldest.id,
        nowIso(this.now()),
      );
    }
  }

  private handleRpcResult(conn: AgentConnection, msg: Record<string, unknown>): void {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const commandId = typeof msg.commandId === 'string' ? msg.commandId : '';
    const pending = this.pendingByRequest.get(requestId);
    if (
      pending === undefined ||
      pending.computerId !== conn.computerId ||
      pending.commandId !== commandId
    ) {
      return;
    }
    this.forgetPending(requestId, commandId);
    if (msg.ok === true) {
      this.completeCommand(conn.computerId, commandId, { ok: true, result: msg.result });
      return;
    }
    const errorRecord = asRecord(msg.error);
    const error: ApiError = {
      code: typeof errorRecord?.code === 'string' ? errorRecord.code : 'INTERNAL_ERROR',
      message:
        typeof errorRecord?.message === 'string' ? errorRecord.message : '指令执行失败',
      retryable: errorRecord?.retryable === true,
    };
    this.completeCommand(conn.computerId, commandId, { ok: false, error });
  }

  private handleAgentClose(conn: AgentConnection): void {
    if (this.agents.get(conn.computerId)?.socket !== conn.socket) {
      this.sockets.delete(conn.socket);
      return;
    }
    if (conn.handshakeTimer !== undefined) clearTimeout(conn.handshakeTimer);
    this.agents.delete(conn.computerId);
    this.sockets.delete(conn.socket);
    this.markPendingUncertain(conn.computerId);
    const timestamp = nowIso(this.now());
    this.db.run(
      `UPDATE computers SET status = 'offline', updated_at = ? WHERE id = ?`,
      timestamp,
      conn.computerId,
    );
    const row = this.db.get<ComputerRow>('SELECT * FROM computers WHERE id = ?', conn.computerId);
    if (row !== undefined) this.broadcastComputer(conn.computerId, toComputer(row));
    this.broadcastSyncState(conn.computerId, 'stale');
  }

  private markPendingUncertain(computerId: string): void {
    for (const [requestId, pending] of [...this.pendingByRequest.entries()]) {
      if (pending.computerId !== computerId) continue;
      this.forgetPending(requestId, pending.commandId);
    }
    const rows = this.db.all<CommandRow>(
      `SELECT * FROM commands
        WHERE computer_id = ? AND state IN ('queued', 'delivered', 'applying')`,
      computerId,
    );
    for (const row of rows) {
      this.transitionCommand(computerId, row.id, 'uncertain');
    }
  }

  private onMobileSocket(
    socket: WebSocket,
    auth: { sessionId: string; deviceId: string; computerId: string; expiresAtMs: number },
  ): void {
    if (this.stopped) {
      socket.close(1001, 'shutting down');
      return;
    }
    const mobile: MobileConnection = {
      socket,
      computerId: auth.computerId,
      sessionId: auth.sessionId,
      deviceId: auth.deviceId,
      lastActivity: this.now().getTime(),
    };
    let connections = this.mobiles.get(auth.computerId);
    if (connections === undefined) {
      connections = new Set<MobileConnection>();
      this.mobiles.set(auth.computerId, connections);
    }
    connections.add(mobile);
    this.sockets.add(socket);
    socket.on('message', (raw: RawData) => this.handleMobileMessage(mobile, raw));
    socket.on('close', () => {
      this.sockets.delete(socket);
      const current = this.mobiles.get(mobile.computerId);
      if (current === undefined) return;
      current.delete(mobile);
      if (current.size === 0) this.mobiles.delete(mobile.computerId);
    });
    socket.on('error', () => {
      try {
        socket.terminate();
      } catch {
        // Socket is already gone.
      }
    });
    try {
      this.sendJson(socket, this.snapshot(auth.computerId));
      const state: SyncStateMessage['state'] = this.isOnline(auth.computerId) ? 'synced' : 'stale';
      this.sendJson(socket, { type: 'sync.state', state } satisfies SyncStateMessage);
    } catch {
      try {
        socket.close(1011, 'snapshot failed');
      } catch {
        // Socket is already gone.
      }
    }
  }

  private handleMobileMessage(mobile: MobileConnection, raw: RawData): void {
    const text = messageTextOf(raw);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (msg === undefined) return;
    mobile.lastActivity = this.now().getTime();
    if (msg.type === 'ping') {
      this.sendJson(mobile.socket, { type: 'pong', at: nowIso(this.now()) });
    }
  }

  private sweep(): void {
    if (this.stopped) return;
    const now = this.now();
    const nowMs = now.getTime();
    for (const [key, ticket] of [...this.tickets.entries()]) {
      if (ticket.expiresAtMs <= nowMs) this.tickets.delete(key);
    }
    const at = nowIso(now);
    for (const conn of [...this.agents.values()]) {
      if (conn.socket.readyState !== WS_OPEN) continue;
      if (nowMs - conn.lastActivity > this.inactivityTimeoutMs) {
        try {
          conn.socket.terminate();
        } catch {
          // Socket is already gone.
        }
        continue;
      }
      if (conn.ready) this.sendJson(conn.socket, { type: 'ping', at });
    }
    for (const connections of [...this.mobiles.values()]) {
      for (const mobile of [...connections]) {
        if (mobile.socket.readyState !== WS_OPEN) continue;
        if (
          !this.identities.isSessionActive(mobile.sessionId) ||
          nowMs - mobile.lastActivity > this.inactivityTimeoutMs
        ) {
          try {
            mobile.socket.terminate();
          } catch {
            // Socket is already gone.
          }
          continue;
        }
        this.sendJson(mobile.socket, { type: 'ping', at });
      }
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Driver results are acknowledgement receipts (ids, timestamps, counters).
 * Persist a bounded JSON copy and strip any accidental credential-looking keys
 * so a command result can never leak a token through REST or realtime.
 */
const RESULT_FORBIDDEN_KEYS = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'agentsecret',
  'csrftoken',
  'password',
  'authorization',
]);
const MAX_RESULT_JSON_BYTES = 16 * 1024;

function scrubResult(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => scrubResult(item, depth + 1) ?? null);
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (RESULT_FORBIDDEN_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))) continue;
      const normalized = scrubResult(entry, depth + 1);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  if (typeof value === 'string') return value.length > 2048 ? value.slice(0, 2048) : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

function sanitizeCommandResult(result: unknown): string | null {
  if (result === undefined) return null;
  let scrubbed: unknown;
  try {
    scrubbed = scrubResult(result);
  } catch {
    return null;
  }
  if (scrubbed === undefined) return null;
  let json: string;
  try {
    json = canonicalJson(scrubbed);
  } catch {
    return null;
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_RESULT_JSON_BYTES) return null;
  return json;
}

function withResult(command: Command, result: unknown): Command {
  return { ...command, result };
}

function parseCapabilityList(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function parseJsonValue(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

function messageTextOf(raw: RawData): string | undefined {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return undefined;
}

function toComputer(row: ComputerRow): Computer {
  const dshVersion = row.dsh_version.trim();
  return {
    id: row.id,
    name: row.name,
    status: row.status as ComputerStatus,
    ...(row.last_seen_at !== null ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
    agentVersion: row.agent_version,
    dsh: {
      status: row.dsh_status as DshStatus,
      ...(dshVersion.length > 0 ? { version: dshVersion } : {}),
    },
  };
}

function toCommand(row: CommandRow): Command {
  const failure = row.failure_json === null ? undefined : asRecord(parseJsonValue(row.failure_json));
  const command: Command = {
    id: row.id,
    action: row.action as AgentAction,
    ...(row.target_id !== null ? { targetId: row.target_id } : {}),
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    state: row.state as CommandState,
    clientMessageId: row.client_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const resultJson = row.result_json ?? null;
  if (command.state === 'applied' && resultJson !== null && resultJson.length > 0) {
    const parsed = parseJsonValue(resultJson);
    if (parsed !== undefined) {
      return withResult({ ...command }, parsed);
    }
  }
  if (
    failure !== undefined &&
    typeof failure.code === 'string' &&
    typeof failure.message === 'string'
  ) {
    return {
      ...command,
      failure: {
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable === true,
      },
    };
  }
  return command;
}

function parseDsh(value: unknown, fallback: string): Computer['dsh'] {
  const record = asRecord(value);
  const rawStatus = record?.status;
  const status: DshStatus =
    rawStatus === 'ready' || rawStatus === 'unavailable' || rawStatus === 'incompatible'
      ? rawStatus
      : fallback === 'ready' || fallback === 'incompatible'
        ? fallback
        : 'unavailable';
  const version =
    typeof record?.version === 'string' && record.version.trim().length > 0
      ? record.version.trim()
      : undefined;
  return { status, ...(version !== undefined ? { version } : {}) };
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify([updatedAt, id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): [string, string] | undefined {
  if (cursor.length === 0 || cursor.length > 512) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}
