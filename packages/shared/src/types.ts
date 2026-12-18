/**
 * Shared domain and wire types for 掌舵 (Helm).
 *
 * TypeScript is the single source of truth for the wire contract. Optional
 * fields are written with `?` and optional payload fields are only present
 * when the protocol says they may be present.
 */

export type Id = string;
export type IsoDateTime = string;

/** Common business error envelope returned by relay REST endpoints. */
export interface ApiError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ErrorResponse {
  error: ApiError;
}

export const COMPUTER_STATUSES = ['online', 'offline'] as const;
export type ComputerStatus = (typeof COMPUTER_STATUSES)[number];

export const DSH_STATUSES = ['ready', 'unavailable', 'incompatible'] as const;
export type DshStatus = (typeof DSH_STATUSES)[number];

export interface DshInfo {
  status: DshStatus;
  version?: string;
}

export interface Computer {
  id: Id;
  name: string;
  status: ComputerStatus;
  lastSeenAt?: IsoDateTime;
  lastSyncedAt?: IsoDateTime;
  agentVersion: string;
  dsh: DshInfo;
}

export interface Device {
  id: Id;
  computerId: Id;
  name: string;
  createdAt: IsoDateTime;
  lastSeenAt?: IsoDateTime;
}

export interface Workspace {
  id: Id;
  name: string;
}

export const SESSION_STATUSES = [
  'idle',
  'running',
  'waiting_input',
  'failed',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface SessionSummary {
  id: Id;
  title: string;
  workspace: Workspace;
  status: SessionStatus;
  updatedAt: IsoDateTime;
  /** Short human-readable description of the latest activity. */
  lastActivity: string;
  sequence: number;
}

export const ACTIVITY_STATES = ['running', 'done', 'failed'] as const;
export type ActivityState = (typeof ACTIVITY_STATES)[number];

export interface MessageActivity {
  id: Id;
  kind: string;
  label: string;
  detail: string;
  state: ActivityState;
  expandable: boolean;
}

export const MESSAGE_ROLES = ['user', 'assistant'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export interface Message {
  id: Id;
  role: MessageRole;
  text: string;
  createdAt: IsoDateTime;
  activity?: MessageActivity;
}

export const RUN_STATUSES = [
  'starting',
  'running',
  'waiting_input',
  'cancelling',
  'cancelled',
  'completed',
  'failed',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunFailure {
  message: string;
  retryable: boolean;
}

export interface Run {
  id: Id;
  sessionId: Id;
  status: RunStatus;
  startedAt: IsoDateTime;
  updatedAt: IsoDateTime;
  summary?: string;
  failure?: RunFailure;
}

export interface QuestionOption {
  id: Id;
  label: string;
  description?: string;
}

export interface Question {
  id: Id;
  header: string;
  prompt: string;
  multiple: boolean;
  allowText: boolean;
  options?: QuestionOption[];
  version: number;
}

export interface Participant {
  id: Id;
  name?: string;
  role?: string;
}

export interface SessionDetail {
  summary: SessionSummary;
  messages: Message[];
  activeRun?: Run;
  pendingQuestions?: Question[];
  participants?: Participant[];
  sequence: number;
}

export const AGENT_ACTIONS = [
  'snapshot',
  'read_session',
  'send_message',
  'create_workspace',
  'create_session',
  'cancel_run',
  'answer_questions',
  'rename_session',
] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export const COMMAND_STATES = [
  'queued',
  'delivered',
  'applying',
  'applied',
  'rejected',
  'uncertain',
] as const;
export type CommandState = (typeof COMMAND_STATES)[number];

export interface CommandFailure {
  code: string;
  message: string;
  retryable: boolean;
}

export interface Command {
  id: Id;
  action: AgentAction;
  targetId?: Id;
  sessionId?: Id;
  state: CommandState;
  clientMessageId: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  failure?: CommandFailure;
  /**
   * Driver acknowledgement recorded when the command reached `applied`.
   * Present on `applied` commands (e.g. `{ sessionId, runId, acceptedAt }`)
   * so clients can resolve the outcome even if a follow-up refresh fails.
   * Never contains credentials.
   */
  result?: unknown;
}

/* -------------------------------------------------------------------------- */
/* Identity, pairing and REST inputs                                           */
/* -------------------------------------------------------------------------- */

export interface EnrollRequest {
  name: string;
  agentVersion: string;
  dshVersion: string;
  capabilities: string[];
}

export interface EnrollResponse {
  computerId: Id;
  agentSecret: string;
}

export interface CreatePairingCodeResponse {
  code: string;
  expiresAt: IsoDateTime;
  pairUrl: string;
}

export interface RedeemPairingRequest {
  code: string;
  deviceName: string;
}

export interface RedeemPairingResponse {
  computer: Computer;
  device: Device;
  csrfToken: string;
}

export interface NativePairRequest {
  code: string;
  deviceName: string;
  platform: "ios";
  appVersion?: string;
  installationId?: string;
}

/** Response for `POST /api/app/pair`; only the native app consumes this. */
export interface NativePairResponse {
  computer: Computer;
  device: Device;
  capabilities: string[];
  /**
   * Opaque Bearer access token; only its SHA-256 hash is stored. Existing
   * clients keep using this field unchanged.
   */
  accessToken: string;
  expiresAt: IsoDateTime;
  /**
   * Single-use refresh token (rotated on every refresh; replay revokes the
   * whole token family). Optional for older servers.
   */
  refreshToken?: string;
  refreshTokenExpiresAt?: IsoDateTime;
  unsupportedCapabilities?: string[];
}

/** Body for `POST /api/app/refresh` (native only). */
export interface NativeRefreshRequest {
  refreshToken: string;
}

/** Response for `POST /api/app/refresh`; access and refresh tokens both rotate. */
export interface NativeRefreshResponse {
  accessToken: string;
  expiresAt: IsoDateTime;
  refreshToken: string;
  refreshTokenExpiresAt: IsoDateTime;
  tokenType: 'Bearer';
}

export interface MeResponse {
  computer: Computer;
  device: Device;
  capabilities: string[];
  /**
   * Actions the connected driver explicitly reports as unsupported. Clients
   * must not present these as available even if a legacy capability name is
   * still present in `capabilities`.
   */
  unsupportedCapabilities?: string[];
}

export interface WorkspacesResponse {
  items: Workspace[];
  syncedAt?: IsoDateTime;
  stale: boolean;
}

export interface SessionListResponse {
  items: SessionSummary[];
  nextCursor?: string;
  syncedAt?: IsoDateTime;
  stale: boolean;
}

export const MESSAGE_MODES = ['followup', 'steer'] as const;
export type MessageMode = (typeof MESSAGE_MODES)[number];

export interface SyncRequest {
  /** Reserved for future filters; send an empty object today. */
  readonly _?: never;
}

export interface CreateSessionRequest {
  workspaceId: Id;
  title?: string;
  prompt: string;
}

export interface CreateWorkspaceRequest {
  /** 电脑上的绝对目录路径；DSH 会创建并登记该目录。 */
  path: string;
  /** 工作区在 DSH 与掌舵中的显示名称。 */
  title: string;
}

export interface SendMessageRequest {
  clientMessageId: string;
  text: string;
  mode: MessageMode;
  expectedRunId?: Id;
  expectedSequence: number;
}

export interface CancelRunRequest {
  sessionId: Id;
  expectedRunId: Id;
}

export interface QuestionAnswer {
  questionId: Id;
  optionIds?: Id[];
  text?: string;
  skip?: true;
}

export interface AnswerQuestionsRequest {
  sessionId: Id;
  questionVersion: number;
  answers: QuestionAnswer[];
}

export interface RenameSessionRequest {
  title: string;
}

export interface RealtimeTicketResponse {
  ticket: string;
  expiresAt: IsoDateTime;
}

/* -------------------------------------------------------------------------- */
/* Realtime protocol                                                           */
/* -------------------------------------------------------------------------- */

export const SYNC_STATES = [
  'synced',
  'syncing',
  'stale',
  'resync_required',
] as const;
export type SyncState = (typeof SYNC_STATES)[number];

/** Session events are intentionally extensible; `type` selects the payload. */
export interface SessionEvent {
  type: string;
  [key: string]: unknown;
}

export interface SnapshotMessage {
  type: 'snapshot';
  computer: Computer;
  sessions: SessionSummary[];
}

export interface ComputerUpdatedMessage {
  type: 'computer.updated';
  computer: Computer;
}

export interface SessionUpsertedMessage {
  type: 'session.upserted';
  session: SessionSummary;
}

export interface SessionEventMessage {
  type: 'session.event';
  sessionId: Id;
  sequence: number;
  event: SessionEvent;
}

export interface CommandUpdatedMessage {
  type: 'command.updated';
  command: Command;
}

export interface SyncStateMessage {
  type: 'sync.state';
  state: SyncState;
}

export interface HeartbeatPing {
  type: 'ping';
  at: IsoDateTime;
}

export interface HeartbeatPong {
  type: 'pong';
  at: IsoDateTime;
}

export type MobileServerMessage =
  | SnapshotMessage
  | ComputerUpdatedMessage
  | SessionUpsertedMessage
  | SessionEventMessage
  | CommandUpdatedMessage
  | SyncStateMessage
  | HeartbeatPing;

export type MobileClientMessage = HeartbeatPong;

/* -------------------------------------------------------------------------- */
/* Relay <-> agent protocol                                                    */
/* -------------------------------------------------------------------------- */

export interface RpcRequest {
  type: 'rpc';
  requestId: Id;
  commandId: Id;
  action: AgentAction;
  /** Validated, action-specific input. Unknown actions are rejected. */
  payload: unknown;
}

export interface RpcResultOk {
  type: 'rpc.result';
  requestId: Id;
  commandId: Id;
  ok: true;
  result: unknown;
}

export interface RpcResultError {
  type: 'rpc.result';
  requestId: Id;
  commandId: Id;
  ok: false;
  error: ApiError;
}

export type RpcResult = RpcResultOk | RpcResultError;

export interface AgentStateMessage {
  type: 'state';
  computer: Computer;
  workspaces: Workspace[];
  sessions: SessionSummary[];
}

export interface AgentEventMessage {
  type: 'event';
  sessionId: Id;
  sequence: number;
  event: SessionEvent;
}

/**
 * Version negotiation is deliberately simple in v1: the agent proposes its
 * versions and relay either accepts or rejects with a stable reason.
 */
export interface AgentHelloMessage {
  type: 'hello';
  agentVersion: string;
  dshVersion: string;
  protocolVersion: number;
  capabilities: string[];
  /**
   * Capabilities the driver explicitly cannot perform (unverified against the
   * real CLI). Relay removes them from `capabilities` and exposes them via
   * `/api/me` so clients never advertise unsupported actions.
   */
  unsupportedCapabilities?: string[];
}

export interface AgentHelloAckMessage {
  type: 'hello.ack';
  protocolVersion: number;
  accepted: boolean;
  reason?: string;
  /**
   * Highest event sequence relay already stored per session. The agent uses it
   * as a floor after a process restart so replayed events are never re-inserted
   * or silently dropped as duplicates.
   */
  sessionSequences?: Record<Id, number>;
}

export type RelayToAgentMessage =
  | RpcRequest
  | AgentHelloAckMessage
  | HeartbeatPing
  | HeartbeatPong;

export type AgentToRelayMessage =
  | RpcResult
  | AgentStateMessage
  | AgentEventMessage
  | AgentHelloMessage
  | HeartbeatPing
  | HeartbeatPong;

/* -------------------------------------------------------------------------- */
/* Capability names                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Canonical capability identifiers shared by agent, relay and clients.
 * A capability is only advertised when the driver actually verified it against
 * the real DSH CLI; unsupported actions must never appear here.
 */
export const CAPABILITIES = {
  sessionsRead: 'sessions.read',
  workspacesRead: 'workspaces.read',
  workspacesCreate: 'workspaces.create',
  messageSend: 'message.send',
  sessionCreate: 'session.create',
  /** Create a session with an explicit title in one step (NOT supported by real dsh CLI). */
  sessionCreateTitle: 'session.create.title',
  sessionRename: 'session.rename',
  /**
   * Permanently delete/archive a session. NOT advertised by the real driver and
   * NOT whitelisted in AGENT_ACTIONS: the public `dsh` CLI has no delete or
   * archive command (see docs/DELETE_SESSION_GAP.md). It may only become a
   * whitelisted action once a real, confirmable public capability exists.
   */
  sessionDelete: 'session.delete',
  runCancel: 'run.cancel',
  questionsAnswer: 'questions.answer',
} as const;

/** Capability that guards `create_session` payloads carrying a `title`. */
export const CREATE_SESSION_TITLE_CAPABILITY = CAPABILITIES.sessionCreateTitle;
/** Capability name reserved for a future, verified delete/archive action. */
export const DELETE_SESSION_CAPABILITY = CAPABILITIES.sessionDelete;

export function hasCapability(capabilities: readonly string[], capability: string): boolean {
  return capabilities.includes(capability);
}
