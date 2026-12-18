import { z } from 'zod';
import { normalize } from 'node:path';
import type { Id, SessionSummary, Workspace } from '@helm/shared';
import {
  answerQuestionsInputSchema,
  cancelRunInputSchema,
  createSessionInputSchema,
  createWorkspaceInputSchema,
  DshDriverError,
  idSchema,
  isDshDriverError,
  listSessionsQuerySchema,
  parseDriverInput,
  readSessionInputSchema,
  renameSessionInputSchema,
  sendMessageInputSchema,
} from './driver.js';
import type {
  CommandReceipt,
  DshDriver,
  DshHealth,
  ListSessionsQuery,
  QuestionAnswerInput,
  SendMessageInput,
  SendMessageReceipt,
  SessionSnapshot,
  WorkspaceSnapshot,
} from './driver.js';
import { createDshProcessRunner, runJsonCommand } from './process-runner.js';
import type { DshCommandRunner } from './process-runner.js';
import {
  parseReadResult,
  parseRuns,
  parseSessionRows,
  parseWorkspaceRows,
  toPublicWorkspace,
  toSessionDetail,
  toSessionSummary,
} from './cli-parse.js';
import type { CliReadResult, CliRunRow, CliWorkspaceRow } from './cli-parse.js';

const DEFAULT_PAGE_SIZE = 50;
const SESSION_SCAN_LIMIT = '100';
const SESSION_READ_LIMIT = '100';
const SESSION_RUNS_LIMIT = '10';
const DEFAULT_CONFLICT_MESSAGE = '目标状态已变化，请刷新后重试';

/**
 * 真实 dsh CLI 上已实测确认回执格式的能力。
 * - `send --session/--workspace ... -`（正文走 stdin）返回
 *   `{run_id, session_id, state, started_at, ended_at, mode, backend, ...}`；
 * - `rename <session_id> <title>` 返回 `{session_id, title}`；
 * - `cancel <run_id>` 返回 `{session_id, run:{run_id, session_id, state, ...}, attempts,
 *   still_busy, activity, queued_runs, backend}`。任务 06E 已在隔离测试会话上对真实运行中
 *   的 run（本地 sleep 45）调用 `cancelRun`，回执 `run.state="cancelled"`、
 *   `still_busy=false`，随后 `dsh status <run_id>` 为 `state="cancelled"` 且带 `ended_at`，
 *   证明取消确实生效。
 * 实测未确认的能力不在此列，调用方（doctor / daemon hello）需据此降级。
 */
export const CLI_DSH_CAPABILITIES = [
  'sessions.read',
  'workspaces.read',
  'workspaces.create',
  'message.send',
  'session.create',
  'session.rename',
  'run.cancel',
  'questions.answer',
] as const;

/**
 * 真实驱动明确声明当前不可用的能力（不在 capabilities 中声明），会被
 * relay `/api/me` 与手机端读取，避免把未支持的动作宣告为可用：
 * - `session.create.title`：公开 `dsh` CLI 的 `send --workspace` 不支持设置标题，
 *   `createSession` 带非空 title 会返回 `DSH_UNSUPPORTED`（可先创建再 `rename`）。
 * - `session.delete`：公开 `dsh` CLI 与帮助文本没有删除/归档会话的命令
 *   （`dsh delete/archive` 只打印 usage），因此不实现 `delete_session`，
 *   也不直接删除 Harness 私有文件。见 docs/DELETE_SESSION_GAP.md。
 *
 * `questions.answer` 已解除屏蔽：2026-12-17 用真实 `dsh answer <run_id>
 * '<answers JSON>'` 在隔离会话实测，单选（choose 标签 / 序号）、多选、
 * 自由文本和 skip 均得到成功回执并使 run 恢复运行（详见
 * docs/QUESTIONS_ANSWER_RECEIPT.md）。
 */
export const CLI_DSH_UNSUPPORTED_CAPABILITIES = [
  'session.create.title',
  'session.delete',
] as const;

function normalizeError(error: unknown): DshDriverError {
  if (isDshDriverError(error)) return error;
  return new DshDriverError('DSH_UNAVAILABLE', 'DSH 当前不可用');
}

function unsupported(message: string): never {
  throw new DshDriverError('DSH_UNSUPPORTED', message);
}

function conflict(message: string = DEFAULT_CONFLICT_MESSAGE): never {
  throw new DshDriverError('CONFLICT', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseVersion(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return undefined;

  const semantic = trimmed.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  if (semantic !== null) return semantic[0];

  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (firstLine === undefined) return undefined;
  const value = firstLine.trim();
  return value.length > 120 ? value.slice(0, 120) : value;
}

function normalizePathForMatch(value: string): string {
  let normalized = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '');
  }
  if (/^[A-Za-z]:\//.test(normalized)) normalized = normalized.toLowerCase();
  return normalized;
}

function hashText(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function externalWorkspace(cwd: string): Workspace {
  const normalized = normalizePathForMatch(cwd);
  const digest = hashText(normalized.length > 0 ? normalized : '<unknown>');
  return {
    id: `external-${digest}`,
    name: `外部工作区 ${digest}`,
  };
}

interface CachedWorkspace {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly sessionCount: number;
  readonly normalizedPath: string;
}

const statusResultSchema = z
  .object({
    session_id: z.string().min(1).optional(),
    running: z.boolean().optional(),
    status: z.string().optional(),
    busy: z.boolean().optional(),
    turn_running: z.boolean().optional(),
  })
  .passthrough();

function normalizeSessionStatus(value: string): 'running' | 'idle' | undefined {
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (
    key === 'running' ||
    key === 'active' ||
    key === 'in_progress' ||
    key === 'waiting_input' ||
    key === 'waiting' ||
    key === 'starting' ||
    key === 'queued'
  ) {
    return 'running';
  }
  if (
    key === 'idle' ||
    key === 'stopped' ||
    key === 'completed' ||
    key === 'complete' ||
    key === 'cancelled' ||
    key === 'canceled' ||
    key === 'failed' ||
    key === 'error'
  ) {
    return 'idle';
  }
  return undefined;
}

function parseStatusResult(raw: unknown, sessionId: string): 'running' | 'idle' {
  const parsed = statusResultSchema.safeParse(raw);
  if (!parsed.success) unsupported('dsh status 输出格式不支持');

  const data = parsed.data;
  if (data.session_id !== undefined && data.session_id !== sessionId) conflict();

  if (typeof data.running === 'boolean') return data.running ? 'running' : 'idle';
  if (typeof data.turn_running === 'boolean') return data.turn_running ? 'running' : 'idle';
  if (typeof data.busy === 'boolean') return data.busy ? 'running' : 'idle';
  if (typeof data.status === 'string') {
    const normalized = normalizeSessionStatus(data.status);
    if (normalized !== undefined) return normalized;
  }
  unsupported('dsh status 输出格式不支持');
}

function parseRunsResult(raw: unknown): CliRunRow[] {
  try {
    return parseRuns(raw);
  } catch (error) {
    if (isDshDriverError(error) && error.code === 'DSH_UNSUPPORTED') {
      throw new DshDriverError('DSH_UNSUPPORTED', 'dsh runs 输出格式不支持');
    }
    throw error;
  }
}

function computeFallbackSequence(
  read: CliReadResult,
  runs: CliRunRow[],
  sessionId: string,
): number {
  let latest = 0;
  for (const message of read.messages) {
    const timestamp = Date.parse(message.time);
    if (Number.isFinite(timestamp) && timestamp > latest) latest = timestamp;
  }
  for (const run of runs) {
    if (run.session_id !== sessionId) continue;
    const started = Date.parse(run.started_at);
    if (Number.isFinite(started) && started > latest) latest = started;
    if (run.ended_at !== undefined) {
      const ended = Date.parse(run.ended_at);
      if (Number.isFinite(ended) && ended > latest) latest = ended;
    }
  }
  return latest;
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d+$/.test(cursor)) {
    throw new DshDriverError('VALIDATION', 'cursor 无效：必须为十进制偏移');
  }
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset)) {
    throw new DshDriverError('VALIDATION', 'cursor 无效：偏移过大');
  }
  return offset;
}

const sendConfirmationSchema = z
  .object({
    session_id: z.string().min(1),
    run_id: z.string().min(1),
  })
  .passthrough();

function parseSendConfirmation(
  raw: unknown,
  expectedSessionId: string | undefined,
  label: string,
): { sessionId: string; runId: string } {
  const parsed = sendConfirmationSchema.safeParse(raw);
  if (!parsed.success) unsupported(`${label} 输出格式不支持`);
  if (
    expectedSessionId !== undefined &&
    parsed.data.session_id !== expectedSessionId
  ) {
    conflict();
  }
  return { sessionId: parsed.data.session_id, runId: parsed.data.run_id };
}

const confirmationRecordSchema = z
  .object({
    ok: z.unknown().optional(),
    success: z.unknown().optional(),
    accepted: z.unknown().optional(),
    answered: z.unknown().optional(),
    updated: z.unknown().optional(),
    renamed: z.unknown().optional(),
    cancelled: z.unknown().optional(),
    run_id: z.unknown().optional(),
    session_id: z.unknown().optional(),
    title: z.unknown().optional(),
    state: z.unknown().optional(),
    status: z.unknown().optional(),
  })
  .passthrough();

function parseConfirmationRecord(
  raw: unknown,
  label: string,
): z.infer<typeof confirmationRecordSchema> {
  const parsed = confirmationRecordSchema.safeParse(raw);
  if (!parsed.success) unsupported(`${label} 输出格式不支持`);
  return parsed.data;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function returnedState(data: z.infer<typeof confirmationRecordSchema>): string | undefined {
  return nonEmptyString(data.state) ?? nonEmptyString(data.status);
}

const cancelNestedRunSchema = z
  .object({
    run_id: z.string().min(1),
    state: z.string().min(1),
    session_id: z.string().min(1).optional(),
  })
  .passthrough();

/**
 * 真实 dsh `cancel <run_id>` 实测返回
 * `{ session_id, run: { run_id, session_id, state, ... }, attempts, still_busy, ... }`
 * （06E 实测 state 为 `cancelled`、still_busy 为 false）。
 * 旧假定的 `{ run_id, cancelled }` 形状仍被接受。
 */
function parseCancelConfirmation(
  raw: unknown,
  runId: string,
  expectedSessionId?: string,
): void {
  const data = parseConfirmationRecord(raw, 'dsh cancel');
  const nested = cancelNestedRunSchema.safeParse(data.run);
  if (nested.success) {
    if (nested.data.run_id !== runId) conflict();
    const nestedSession = nested.data.session_id;
    const topSession = nonEmptyString(data.session_id);
    if (nestedSession !== undefined && topSession !== undefined && nestedSession !== topSession) {
      conflict();
    }
    if (
      expectedSessionId !== undefined &&
      topSession !== undefined &&
      topSession !== expectedSessionId
    ) {
      conflict();
    }
    if (
      expectedSessionId !== undefined &&
      nestedSession !== undefined &&
      nestedSession !== expectedSessionId
    ) {
      conflict();
    }
    return;
  }

  const returnedRunId = nonEmptyString(data.run_id);
  if (returnedRunId !== undefined && returnedRunId !== runId) conflict();
  if (data.cancelled === true) return;
  if (returnedState(data) !== undefined) return;
  unsupported('dsh cancel 输出格式不支持');
}

function parseAnswerConfirmation(raw: unknown, runId: string): void {
  const data = parseConfirmationRecord(raw, 'dsh answer');
  const returnedRunId = nonEmptyString(data.run_id);
  if (returnedRunId !== undefined && returnedRunId !== runId) conflict();
  if (
    data.ok === true ||
    data.success === true ||
    data.accepted === true ||
    data.answered === true
  ) {
    return;
  }
  if (returnedState(data) !== undefined) return;
  unsupported('dsh answer 输出格式不支持');
}

function parseRenameConfirmation(raw: unknown, sessionId: string, title: string): void {
  const data = parseConfirmationRecord(raw, 'dsh rename');
  const returnedSessionId = nonEmptyString(data.session_id);
  if (returnedSessionId !== undefined && returnedSessionId !== sessionId) conflict();
  if (typeof data.title === 'string' && data.title !== title) conflict();
  if (
    data.ok === true ||
    data.success === true ||
    data.renamed === true ||
    data.updated === true
  ) {
    return;
  }
  if (returnedSessionId === sessionId) return;
  unsupported('dsh rename 输出格式不支持');
}

/**
 * Translate shared `QuestionAnswer` entries into the real `dsh answer` JSON
 * shape: `[{ question_id, choose: [label|number], text, skip }]`.
 *
 * The real CLI matches options by their label or displayed 1-based number and
 * rejects `option_ids` ("give choose, text or skip"). Our wire option ids are
 * `opt-<number>-<label>` (or the bare label), so we look up the pending
 * question from the session detail and translate option ids back into labels.
 */
function toCliAnswers(
  answers: QuestionAnswerInput[],
  detail: SessionSnapshot,
): Record<string, unknown>[] {
  const pending = detail.pendingQuestions ?? [];
  return answers.map((answer) => {
    const entry: Record<string, unknown> = { question_id: answer.questionId };
    if (answer.skip === true) {
      entry.skip = true;
      return entry;
    }
    if (answer.optionIds !== undefined) {
      const question = pending.find((item) => item.id === answer.questionId);
      const options = question?.options ?? [];
      const resolved: string[] = [];
      for (const optionId of answer.optionIds) {
        const match = options.find((option) => option.id === optionId);
        resolved.push(match !== undefined ? match.label : optionId);
      }
      entry.choose = resolved;
    }
    if (answer.text !== undefined) entry.text = answer.text;
    return entry;
  });
}

function confirmCurrentQuestion(
  detail: SessionSnapshot,
  runId: string,
  questionVersion: number,
  answers: QuestionAnswerInput[],
): void {
  const activeRun = detail.activeRun;
  if (activeRun === undefined) conflict('当前没有待回答的问题');
  if (activeRun.id !== runId) conflict();
  if (activeRun.status !== 'waiting_input') conflict('当前运行没有待回答的问题');

  // Preferred path: questions parsed from the real `dsh runs`/`dsh status`
  // question block, which carry our synthesized option ids and content hash.
  const pending = detail.pendingQuestions;
  if (pending !== undefined && pending.length > 0) {
    const version = pending[0]?.version;
    if (version !== undefined && version !== questionVersion) {
      conflict('问题版本已变化，请刷新后重试');
    }
    const ids = new Set(pending.map((question) => question.id));
    for (const answer of answers) {
      if (!ids.has(answer.questionId)) conflict('当前问题已变化，请刷新后重试');
    }
    return;
  }

  // Legacy/mock fallback: a `{ id, version }` object attached to the run.
  const runRecord: Record<string, unknown> | undefined = isRecord(activeRun)
    ? activeRun
    : undefined;
  const question =
    runRecord !== undefined && isRecord(runRecord.question)
      ? runRecord.question
      : undefined;
  const versionValue =
    question?.version ?? question?.questionVersion ?? runRecord?.questionVersion;
  if (typeof versionValue === 'number' && versionValue !== questionVersion) {
    conflict('问题版本已变化，请刷新后重试');
  }

  const currentQuestionId = nonEmptyString(question?.id);
  if (
    currentQuestionId !== undefined &&
    !answers.some((answer) => answer.questionId === currentQuestionId)
  ) {
    conflict('当前问题已变化，请刷新后重试');
  }
}

export interface CliDshDriverOptions {
  runner?: DshCommandRunner;
  clock?: () => string;
}

export class CliDshDriver implements DshDriver {
  private readonly runner: DshCommandRunner;
  private readonly clock: () => string;
  private workspaceCache: CachedWorkspace[] | null = null;

  constructor(options: CliDshDriverOptions = {}) {
    this.runner = options.runner ?? createDshProcessRunner();
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  private async runJson(args: readonly string[]): Promise<unknown> {
    try {
      return await runJsonCommand(this.runner, args);
    } catch (error) {
      throw normalizeError(error);
    }
  }

  private async runJsonWithStdin(
    args: readonly string[],
    stdin: string,
  ): Promise<unknown> {
    try {
      return await runJsonCommand(this.runner, args, { stdin });
    } catch (error) {
      throw normalizeError(error);
    }
  }

  private cachedWorkspaceFromRow(row: CliWorkspaceRow): CachedWorkspace {
    const publicWorkspace = toPublicWorkspace(row);
    return {
      id: row.id,
      path: row.path,
      name: publicWorkspace.name,
      sessionCount: row.session_count,
      normalizedPath: normalizePathForMatch(row.path),
    };
  }

  private async loadWorkspaces(force: boolean): Promise<CliWorkspaceRow[]> {
    if (!force && this.workspaceCache !== null) {
      return this.workspaceCache.map((workspace) => ({
        id: workspace.id,
        path: workspace.path,
        title: workspace.name,
        session_count: workspace.sessionCount,
      }));
    }

    const raw = await this.runJson(['workspaces']);
    let rows: CliWorkspaceRow[];
    try {
      rows = parseWorkspaceRows(raw);
    } catch (error) {
      if (isDshDriverError(error) && error.code === 'DSH_UNSUPPORTED') {
        throw new DshDriverError('DSH_UNSUPPORTED', 'dsh workspaces 输出格式不支持');
      }
      throw error;
    }

    this.workspaceCache = rows.map((row) => this.cachedWorkspaceFromRow(row));
    return rows;
  }

  private async ensureWorkspaceCache(): Promise<CachedWorkspace[]> {
    if (this.workspaceCache === null) await this.loadWorkspaces(false);
    return this.workspaceCache ?? [];
  }

  private async workspaceForCwd(cwd: string): Promise<Workspace> {
    const cache = await this.ensureWorkspaceCache();
    const normalizedCwd = normalizePathForMatch(cwd);
    const matched = cache.find((workspace) => workspace.normalizedPath === normalizedCwd);
    if (matched !== undefined) return { id: matched.id, name: matched.name };
    return externalWorkspace(cwd);
  }

  /**
   * 版本信息是可选探测：真实 dsh（dsh-baton CLI）没有 `--version` 子命令，
   * 探测失败不能使健康检查失败，无法确认时返回 undefined。
   * 只接受清晰的语义化版本，避免把 usage 文本当成版本号。
   */
  private async probeVersion(): Promise<string | undefined> {
    try {
      const versionOutput = await this.runner.run(['--version']);
      const parsed = parseVersion(versionOutput.stdout);
      if (parsed !== undefined) return parsed;
    } catch {
      // 版本探测失败可忽略：真实 dsh 没有 --version 子命令
    }
    try {
      const helpOutput = await this.runner.run(['--help']);
      const combined = `${helpOutput.stdout}\n${helpOutput.stderr}`;
      const explicit = combined.match(/version\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i);
      if (explicit !== null && explicit[1] !== undefined) return explicit[1];
    } catch {
      // 版本探测失败可忽略
    }
    return undefined;
  }

  async health(): Promise<DshHealth> {
    // 真实 dsh 健康以 `dsh workspaces` 成功并返回有效 JSON 为准。
    await this.loadWorkspaces(true);
    const version = await this.probeVersion();

    const health: DshHealth = {
      status: 'ready',
      checkedAt: this.clock(),
      capabilities: [...CLI_DSH_CAPABILITIES],
      unsupportedCapabilities: [...CLI_DSH_UNSUPPORTED_CAPABILITIES],
    };
    if (version !== undefined) health.version = version;
    return health;
  }

  async listWorkspaces(): Promise<WorkspaceSnapshot[]> {
    const rows = await this.loadWorkspaces(true);
    return rows.map((row) => toPublicWorkspace(row));
  }

  async createWorkspace(path: string, title: string): Promise<CommandReceipt> {
    const parsed = parseDriverInput(
      createWorkspaceInputSchema,
      { path, title },
      'createWorkspace',
    );
    const raw = await this.runJson([
      'new-workspace',
      normalize(parsed.path),
      '--title',
      parsed.title,
    ]);
    const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : undefined;
    const workspaceId = typeof record?.id === 'string' ? record.id.trim() : '';
    if (workspaceId.length === 0) unsupported('dsh new-workspace 回执缺少工作区 id');
    this.workspaceCache = null;
    return {
      action: 'create_workspace',
      workspaceId,
      acceptedAt: this.clock(),
    };
  }

  async listSessions(query?: ListSessionsQuery): Promise<SessionSummary[]> {
    const parsedQuery = parseDriverInput(
      listSessionsQuerySchema,
      query ?? {},
      'listSessions',
    );
    const offset = decodeCursor(parsedQuery.cursor);
    const limit = parsedQuery.limit ?? DEFAULT_PAGE_SIZE;

    const cache = await this.ensureWorkspaceCache();
    const raw = await this.runJson(['sessions', '--limit', SESSION_SCAN_LIMIT]);
    let rows;
    try {
      rows = parseSessionRows(raw);
    } catch (error) {
      if (isDshDriverError(error) && error.code === 'DSH_UNSUPPORTED') {
        throw new DshDriverError('DSH_UNSUPPORTED', 'dsh sessions 输出格式不支持');
      }
      throw error;
    }

    const summaries: SessionSummary[] = [];
    for (const row of rows) {
      const normalizedCwd = normalizePathForMatch(row.cwd);
      const matched = cache.find((workspace) => workspace.normalizedPath === normalizedCwd);
      const workspace: Workspace =
        matched !== undefined
          ? { id: matched.id, name: matched.name }
          : externalWorkspace(row.cwd);
      summaries.push(toSessionSummary(row, workspace));
    }

    const filtered =
      parsedQuery.workspaceId === undefined
        ? summaries
        : summaries.filter((summary) => summary.workspace.id === parsedQuery.workspaceId);
    return filtered.slice(offset, offset + limit);
  }

  async readSession(id: Id): Promise<SessionSnapshot> {
    const sessionId = parseDriverInput(readSessionInputSchema, { sessionId: id }, 'readSession');

    const [readRaw, statusRaw, runsRaw] = await Promise.all([
      this.runJson(['read', sessionId.sessionId, '--last', SESSION_READ_LIMIT]),
      this.runJson(['status', sessionId.sessionId]),
      this.runJson([
        'runs',
        '--session',
        sessionId.sessionId,
        '--limit',
        SESSION_RUNS_LIMIT,
      ]),
    ]);

    let read: CliReadResult;
    try {
      read = parseReadResult(readRaw);
    } catch (error) {
      if (isDshDriverError(error) && error.code === 'DSH_UNSUPPORTED') {
        throw new DshDriverError('DSH_UNSUPPORTED', 'dsh read 输出格式不支持');
      }
      throw error;
    }
    if (read.session_id !== sessionId.sessionId) conflict();

    const status = parseStatusResult(statusRaw, sessionId.sessionId);
    const runs = parseRunsResult(runsRaw);
    const workspace = await this.workspaceForCwd(read.cwd);
    const sequence = computeFallbackSequence(read, runs, sessionId.sessionId);
    return toSessionDetail(read, status, runs, workspace, sequence);
  }

  async sendMessage(
    sessionId: Id,
    input: SendMessageInput,
  ): Promise<SendMessageReceipt> {
    const parsedSessionId = parseDriverInput(idSchema, sessionId, 'sendMessage.sessionId');
    const parsedInput = parseDriverInput(sendMessageInputSchema, input, 'sendMessage');

    // 真实 dsh CLI 不接受 `--` 作为消息分隔符，但公开支持 `<message> == "-"`
    // 从 stdin 读取正文（见 `dsh --help`）。正文只经由 stdin 传递，
    // 因此任何以 `-` 开头或含引号/分号的文本都不会被当成新的 CLI 参数。
    const raw = await this.runJsonWithStdin(
      ['send', '--session', parsedSessionId, '--mode', parsedInput.mode, '-'],
      parsedInput.text,
    );
    const confirmation = parseSendConfirmation(raw, parsedSessionId, 'dsh send');

    return {
      action: 'send_message',
      sessionId: confirmation.sessionId,
      runId: confirmation.runId,
      clientMessageId: parsedInput.clientMessageId,
      acceptedAt: this.clock(),
    };
  }

  async createSession(
    workspaceId: Id,
    prompt: string,
    title?: string,
  ): Promise<CommandReceipt> {
    const parsed = parseDriverInput(
      createSessionInputSchema,
      { workspaceId, prompt, ...(title !== undefined ? { title } : {}) },
      'createSession',
    );
    if (parsed.title !== undefined && parsed.title.trim().length > 0) {
      unsupported('当前 dsh CLI 不支持可靠地设置会话标题');
    }

    // 同 sendMessage：正文走 stdin，避免 `--`（真实 CLI 不支持）与选项注入。
    const raw = await this.runJsonWithStdin(
      ['send', '--workspace', parsed.workspaceId, '-'],
      parsed.prompt,
    );
    const confirmation = parseSendConfirmation(raw, undefined, 'dsh send --workspace');

    return {
      action: 'create_session',
      sessionId: confirmation.sessionId,
      runId: confirmation.runId,
      acceptedAt: this.clock(),
    };
  }

  async cancelRun(runId: Id, expectedSessionId: Id): Promise<CommandReceipt> {
    const parsed = parseDriverInput(
      cancelRunInputSchema,
      { runId, expectedSessionId },
      'cancelRun',
    );

    const detail = await this.readSession(parsed.expectedSessionId);
    if (detail.activeRun === undefined || detail.activeRun.id !== parsed.runId) {
      conflict('目标运行不属于该会话或已不再运行');
    }

    const raw = await this.runJson(['cancel', parsed.runId]);
    parseCancelConfirmation(raw, parsed.runId, parsed.expectedSessionId);

    return {
      action: 'cancel_run',
      sessionId: parsed.expectedSessionId,
      runId: parsed.runId,
      acceptedAt: this.clock(),
    };
  }

  async answerQuestions(
    runId: Id,
    sessionId: Id,
    questionVersion: number,
    answers: QuestionAnswerInput[],
  ): Promise<CommandReceipt> {
    const parsed = parseDriverInput(
      answerQuestionsInputSchema,
      { runId, sessionId, questionVersion, answers },
      'answerQuestions',
    );

    const detail = await this.readSession(parsed.sessionId);
    confirmCurrentQuestion(detail, parsed.runId, parsed.questionVersion, parsed.answers);

    const cliAnswers = toCliAnswers(parsed.answers, detail);
    const raw = await this.runJson([
      'answer',
      parsed.runId,
      JSON.stringify(cliAnswers),
    ]);
    parseAnswerConfirmation(raw, parsed.runId);

    return {
      action: 'answer_questions',
      sessionId: parsed.sessionId,
      runId: parsed.runId,
      acceptedAt: this.clock(),
    };
  }

  async renameSession(id: Id, title: string): Promise<CommandReceipt> {
    const parsed = parseDriverInput(
      renameSessionInputSchema,
      { sessionId: id, title },
      'renameSession',
    );

    // 真实 dsh `rename <session_id> <title>` 实测返回 `{session_id, title}`，
    // 且以 `-` 开头的标题会被原样接受（不作为选项解析），无需额外分隔符。
    const raw = await this.runJson(['rename', parsed.sessionId, parsed.title]);
    parseRenameConfirmation(raw, parsed.sessionId, parsed.title);

    return {
      action: 'rename_session',
      sessionId: parsed.sessionId,
      acceptedAt: this.clock(),
    };
  }
}
