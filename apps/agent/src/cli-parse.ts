import { z } from 'zod';
import type {
  Message,
  MessageActivity,
  Question,
  QuestionOption,
  Run,
  RunStatus,
  SessionDetail,
  SessionStatus,
  SessionSummary,
  Workspace,
} from '@helm/shared';
import { DshDriverError } from './driver.js';

const UNSUPPORTED_MESSAGE = '输出格式不支持';
const LAST_ACTIVITY_FALLBACK = '最近更新';
const EPOCH_ISO = new Date(0).toISOString();

function unsupported(): never {
  throw new DshDriverError('DSH_UNSUPPORTED', UNSUPPORTED_MESSAGE);
}

function parseWith<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) unsupported();
  return result.data;
}

function toIsoDate(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) unsupported();
  return new Date(parsed).toISOString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBlankRow(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every(
    (entry) =>
      entry === null ||
      entry === undefined ||
      (typeof entry === 'string' && entry.trim().length === 0),
  );
}

function displayTitle(title: string, fallback: string): string {
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

const nullableTitleSchema = z
  .string()
  .nullable()
  .transform((value) => value ?? '');

const workspaceRowSchema = z.object({
  id: z.string().min(1),
  path: z.string(),
  title: nullableTitleSchema,
  session_count: z.number().int().nonnegative(),
});

export type CliWorkspaceRow = z.infer<typeof workspaceRowSchema>;

export function parseWorkspaceRows(raw: unknown): CliWorkspaceRow[] {
  return parseWith(z.array(workspaceRowSchema), raw);
}

const sessionRowSchema = z.object({
  session_id: z.string().min(1),
  cwd: z.string(),
  title: nullableTitleSchema,
  updated_at: z.string(),
  running: z.boolean(),
});

export type CliSessionRow = z.infer<typeof sessionRowSchema>;

export function parseSessionRows(raw: unknown): CliSessionRow[] {
  const rows = parseWith(z.array(z.unknown()), raw).filter((row) => !isBlankRow(row));
  return rows.map((row) => {
    const parsed = parseWith(sessionRowSchema, row);
    toIsoDate(parsed.updated_at);
    return parsed;
  });
}

const messageRowSchema = z
  .object({
    role: z.string(),
    time: z.string(),
    text: z.string(),
    tools: z.unknown().optional(),
  })
  .passthrough();

export type CliMessageRow = z.infer<typeof messageRowSchema>;

const readResultSchema = z
  .object({
    session_id: z.string().min(1),
    cwd: z.string(),
    title: nullableTitleSchema,
    total_messages: z.number().int().nonnegative(),
    messages: z.array(messageRowSchema),
  })
  .passthrough();

export type CliReadResult = z.infer<typeof readResultSchema>;

export function parseReadResult(raw: unknown): CliReadResult {
  const result = parseWith(readResultSchema, raw);
  for (const message of result.messages) toIsoDate(message.time);
  return result;
}

export type DshRunState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting_input'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed';

const RUN_STATE_ALIASES: Readonly<Record<string, DshRunState>> = {
  queued: 'queued',
  pending: 'queued',
  starting: 'starting',
  started: 'starting',
  running: 'running',
  in_progress: 'running',
  active: 'running',
  waiting_input: 'waiting_input',
  waiting: 'waiting_input',
  cancelling: 'cancelling',
  canceling: 'cancelling',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  aborted: 'cancelled',
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  succeeded: 'completed',
  success: 'completed',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
};

function normalizeRunState(value: string): DshRunState | undefined {
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return RUN_STATE_ALIASES[key];
}

const runRowSchema = z
  .object({
    run_id: z.string().min(1),
    session_id: z.string().min(1),
    state: z.string(),
    started_at: z.string(),
    ended_at: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();

export interface CliRunRow {
  run_id: string;
  session_id: string;
  state: DshRunState;
  started_at: string;
  ended_at?: string;
  error?: string;
  question?: unknown;
  questionVersion?: unknown;
}

export function parseRuns(raw: unknown): CliRunRow[] {
  const items = parseWith(z.array(z.unknown()), raw);
  const runs: CliRunRow[] = [];
  for (const item of items) {
    if (isBlankRow(item)) continue;
    if (!isPlainRecord(item) || typeof item.run_id !== 'string' || item.run_id.length === 0) {
      continue;
    }
    const parsed = parseWith(runRowSchema, item);
    const state = normalizeRunState(parsed.state);
    if (state === undefined) unsupported();
    const run = {
      ...(parsed as Record<string, unknown>),
      run_id: parsed.run_id,
      session_id: parsed.session_id,
      state,
      started_at: toIsoDate(parsed.started_at),
    } as CliRunRow;
    if (parsed.ended_at != null && parsed.ended_at !== '') {
      run.ended_at = toIsoDate(parsed.ended_at);
    } else {
      delete run.ended_at;
    }
    if (parsed.error != null && parsed.error !== '') {
      run.error = parsed.error;
    } else {
      delete run.error;
    }
    runs.push(run);
  }
  return runs;
}

const cliQuestionOptionSchema = z
  .object({
    number: z.number().optional(),
    label: z.string().min(1),
    description: z.string().optional(),
  })
  .passthrough();

const cliQuestionSchema = z
  .object({
    id: z.string().min(1),
    header: z.string().optional(),
    question: z.string().min(1),
    multi_select: z.boolean().optional(),
    options: z.array(cliQuestionOptionSchema).optional(),
    free_text: z.boolean().optional(),
  })
  .passthrough();

const cliQuestionBlockSchema = z
  .object({
    question_id: z.string().optional(),
    count: z.number().optional(),
    questions: z.array(cliQuestionSchema),
  })
  .passthrough();

function stableVersion(seed: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2_000_000_000 + 1;
}

/**
 * Convert the real `dsh status <session>` / `dsh runs` question block
 * (`{ question_id, count, questions: [{ id, header, question, multi_select,
 * options: [{ number, label, description? }], free_text }] }`) into the shared
 * wire `Question` list.
 *
 * The real CLI exposes options by number + label (no stable option id), so we
 * synthesize an option id from the label (prefixed by the number when present)
 * and keep the label for translating answers back into `dsh answer`'s `choose`
 * array. The version is a deterministic hash of the question content: it is
 * stable across polls and changes whenever the pending question changes, which
 * is what the relay's optimistic concurrency check needs.
 *
 * Legacy/mock shapes without a `questions` array return undefined so older
 * fixtures keep their previous behavior.
 */
export function parsePendingQuestions(raw: unknown): Question[] | undefined {
  if (!isPlainRecord(raw) || !Array.isArray(raw.questions)) return undefined;
  const parsed = cliQuestionBlockSchema.safeParse(raw);
  if (!parsed.success || parsed.data.questions.length === 0) return undefined;

  const seed = JSON.stringify(
    parsed.data.questions.map((question) => ({
      id: question.id,
      prompt: question.question,
      multiple: question.multi_select === true,
      allowText: question.free_text === true,
      options: (question.options ?? []).map((option) => [option.number ?? null, option.label]),
    })),
  );
  const version = stableVersion(seed);

  return parsed.data.questions.map((question) => {
    const options: QuestionOption[] = (question.options ?? []).map((option, index) => {
      const id =
        typeof option.number === 'number'
          ? `opt-${String(option.number)}-${option.label}`
          : option.label;
      const normalized: QuestionOption = { id, label: option.label };
      if (typeof option.description === 'string' && option.description.length > 0) {
        normalized.description = option.description;
      }
      void index;
      return normalized;
    });
    const shared: Question = {
      id: question.id,
      header:
        typeof question.header === 'string' && question.header.trim().length > 0
          ? question.header
          : question.id,
      prompt: question.question,
      multiple: question.multi_select === true,
      allowText: question.free_text === true,
      version,
    };
    if (options.length > 0) shared.options = options;
    return shared;
  });
}

export function toPublicWorkspace(row: CliWorkspaceRow): Workspace {
  const fallback = row.path.trim().length > 0 ? row.path.trim() : row.id;
  return {
    id: row.id,
    name: displayTitle(row.title, fallback),
  };
}

export function toSessionSummary(
  row: CliSessionRow,
  workspace: Workspace,
): SessionSummary {
  const title = displayTitle(row.title, LAST_ACTIVITY_FALLBACK);
  const updatedAt = toIsoDate(row.updated_at);
  return {
    id: row.session_id,
    title,
    workspace,
    status: row.running ? 'running' : 'idle',
    updatedAt,
    lastActivity: title,
    sequence: Date.parse(updatedAt),
  };
}

function fnv1aId(sessionId: string, role: string, time: string, index: number): string {
  const input = `${sessionId}\u0000${role}\u0000${time}\u0000${index}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `msg-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function summarizeTools(tools: unknown): string {
  const entries = Array.isArray(tools) ? tools : [tools];
  const present = entries.filter((entry) => entry !== null && entry !== undefined);
  const names: string[] = [];
  for (const entry of present) {
    let name: unknown = entry;
    if (isPlainRecord(entry)) {
      name = entry.name ?? entry.tool ?? entry.tool_name ?? entry.type;
    }
    if (typeof name === 'string' && name.trim().length > 0) {
      names.push(name.trim());
    }
  }
  const countText = `${present.length} 个工具`;
  return names.length > 0 ? `${countText}：${names.join(', ')}` : countText;
}

function hasTools(tools: unknown): boolean {
  if (tools === null || tools === undefined) return false;
  return Array.isArray(tools) ? tools.length > 0 : true;
}

function toMessages(read: CliReadResult): Message[] {
  const messages: Message[] = [];
  read.messages.forEach((row, index) => {
    if (row.role !== 'user' && row.role !== 'assistant') return;
    const createdAt = toIsoDate(row.time);
    const id = fnv1aId(read.session_id, row.role, row.time, index);
    const message: Message = {
      id,
      role: row.role,
      text: row.text,
      createdAt,
    };
    if (row.role === 'assistant' && hasTools(row.tools)) {
      const activity: MessageActivity = {
        id: `${id}-activity`,
        kind: 'tools',
        label: '工具调用',
        detail: summarizeTools(row.tools),
        state: 'done',
        expandable: false,
      };
      message.activity = activity;
    }
    messages.push(message);
  });
  return messages;
}

function toRunStatus(state: DshRunState): RunStatus {
  return state === 'queued' ? 'starting' : state;
}

const TERMINAL_DSH_STATES: ReadonlySet<DshRunState> = new Set([
  'completed',
  'cancelled',
  'failed',
]);

function findActiveRun(sessionId: string, runs: CliRunRow[] | undefined): CliRunRow | undefined {
  if (!runs) return undefined;
  const candidates = runs.filter(
    (run) => run.session_id === sessionId && !TERMINAL_DSH_STATES.has(run.state),
  );
  return candidates.at(-1);
}

function toActiveRun(run: CliRunRow): Run {
  const active = {
    id: run.run_id,
    sessionId: run.session_id,
    status: toRunStatus(run.state),
    startedAt: run.started_at,
    updatedAt: run.ended_at ?? run.started_at,
  } as Run;
  if (run.error !== undefined) {
    active.failure = { message: run.error, retryable: false };
  }
  if (run.question !== undefined) {
    (active as Run & { question?: unknown }).question = run.question;
  }
  if (run.questionVersion !== undefined) {
    (active as Run & { questionVersion?: unknown }).questionVersion = run.questionVersion;
  }
  return active;
}

function latestTimestamp(read: CliReadResult, sessionId: string, runs: CliRunRow[] | undefined): string {
  let latest = Date.parse(EPOCH_ISO);
  for (const message of read.messages) {
    const parsed = Date.parse(message.time);
    if (parsed > latest) latest = parsed;
  }
  for (const run of runs ?? []) {
    if (run.session_id !== sessionId) continue;
    const started = Date.parse(run.started_at);
    if (started > latest) latest = started;
    if (run.ended_at !== undefined) {
      const ended = Date.parse(run.ended_at);
      if (ended > latest) latest = ended;
    }
  }
  return new Date(latest).toISOString();
}

export function toSessionDetail(
  read: CliReadResult,
  status: SessionStatus | undefined,
  runs: CliRunRow[] | undefined,
  workspace: Workspace,
  fallbackSequence: number,
): SessionDetail {
  const title = displayTitle(read.title, LAST_ACTIVITY_FALLBACK);
  const activeRunRow = findActiveRun(read.session_id, runs);
  const activeRun = activeRunRow ? toActiveRun(activeRunRow) : undefined;
  const pendingQuestions = activeRunRow ? parsePendingQuestions(activeRunRow.question) : undefined;
  const latestRun = (runs ?? [])
    .filter((run) => run.session_id === read.session_id)
    .sort((left, right) => (left.ended_at ?? left.started_at).localeCompare(right.ended_at ?? right.started_at))
    .at(-1);
  const terminalActivity =
    latestRun?.state === 'cancelled'
      ? '已停止'
      : latestRun?.state === 'completed'
        ? '已完成'
        : latestRun?.state === 'failed'
          ? '运行失败'
          : undefined;
  const effectiveStatus: SessionStatus = pendingQuestions
    ? 'waiting_input'
    : status === 'running' || activeRun
      ? 'running'
      : 'idle';
  const summary: SessionSummary = {
    id: read.session_id,
    title,
    workspace,
    status: effectiveStatus,
    updatedAt: latestTimestamp(read, read.session_id, runs),
    lastActivity: terminalActivity ?? title,
    sequence: fallbackSequence,
  };
  const detail: SessionDetail = {
    summary,
    messages: toMessages(read),
    sequence: fallbackSequence,
  };
  if (activeRun) detail.activeRun = activeRun;
  if (pendingQuestions !== undefined && pendingQuestions.length > 0) {
    detail.pendingQuestions = pendingQuestions;
  }
  return detail;
}
