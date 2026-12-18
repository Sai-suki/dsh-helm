import {
  canTransitionRun,
  isTerminalRunStatus,
  validateQuestionAnswers,
  type ActivityState,
  type AgentAction,
  type ApiError,
  type Id,
  type Message,
  type MessageMode,
  type Question,
  type QuestionAnswer,
  type Run,
  type RunStatus,
  type SessionDetail,
  type SessionStatus,
  type SessionSummary,
  type Workspace,
} from '@helm/shared';
import {
  DSH_ERROR_CODES,
  DshDriverError,
  answerQuestionsInputSchema,
  cancelRunInputSchema,
  createSessionInputSchema,
  createWorkspaceInputSchema,
  listSessionsQuerySchema,
  parseDriverInput,
  readSessionInputSchema,
  renameSessionInputSchema,
  sendMessageInputSchema,
  type CommandReceipt,
  type DshDriver,
  type DshErrorCode,
  type DshHealth,
  type SendMessageReceipt,
} from './driver.js';

export type FakeFailureInput =
  | DshDriverError
  | ApiError
  | DshErrorCode
  | Error
  | { code?: string; message?: string; retryable?: boolean };

export interface FakeDshDriverOptions {
  clock?: () => string;
  workspaces?: Workspace[];
  sessions?: SessionDetail[];
}

interface CachedSend {
  fingerprint: string;
  receipt: SendMessageReceipt;
}

function parseCursor(cursor: string): number {
  if (!/^\d+$/.test(cursor)) {
    throw new DshDriverError('VALIDATION', 'cursor 无效');
  }
  const value = Number(cursor);
  if (!Number.isSafeInteger(value)) {
    throw new DshDriverError('VALIDATION', 'cursor 无效');
  }
  return value;
}

function titleFromPrompt(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, ' ').trim();
  const chars = [...normalized];
  return chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : normalized;
}

/** Deterministic in-memory driver for agent tests and local fixtures. */
export class FakeDshDriver implements DshDriver {
  private readonly clock: () => string;
  private readonly workspaces = new Map<Id, Workspace>();
  private readonly sessions = new Map<Id, SessionDetail>();
  private readonly runs = new Map<Id, Run>();
  private readonly sendCache = new Map<string, CachedSend>();
  private readonly applyCounts = new Map<string, number>();
  private readonly queuedFailures: DshDriverError[] = [];
  private readonly questionVersions = new Map<Id, number>();
  private readonly submittedAnswers = new Map<
    Id,
    Array<{ questionVersion: number; answers: QuestionAnswer[] }>
  >();
  private counter = 0;

  constructor(options: FakeDshDriverOptions = {}) {
    this.clock = options.clock ?? (() => '2026-01-01T00:00:00.000Z');
    const workspaces = options.workspaces ?? [
      { id: 'workspace-default', name: '默认工作区' },
    ];
    for (const workspace of workspaces) {
      this.workspaces.set(workspace.id, structuredClone(workspace));
    }
    for (const session of options.sessions ?? []) {
      const copy = structuredClone(session);
      this.sessions.set(copy.summary.id, copy);
      if (copy.activeRun) this.runs.set(copy.activeRun.id, copy.activeRun);
      const maxVersion = Math.max(
        0,
        ...(copy.pendingQuestions ?? []).map((question) => question.version),
      );
      this.questionVersions.set(copy.summary.id, maxVersion);
    }
  }

  private now(): string {
    return this.clock();
  }

  private nextId(prefix: string): Id {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private consumeFailure(): void {
    const failure = this.queuedFailures.shift();
    if (failure) throw failure;
  }

  private bump(
    session: SessionDetail,
    at: string,
    activity: string,
    status?: SessionStatus,
  ): void {
    session.sequence += 1;
    session.summary.sequence = session.sequence;
    session.summary.updatedAt = at;
    session.summary.lastActivity = activity;
    if (status !== undefined) session.summary.status = status;
  }

  private makeReceipt(
    action: AgentAction,
    at: string,
    fields: {
      sessionId?: Id;
      workspaceId?: Id;
      runId?: Id;
      clientMessageId?: string;
      sequence?: number;
    } = {},
  ): CommandReceipt {
    const receipt: CommandReceipt = { action, acceptedAt: at };
    if (fields.sessionId !== undefined) receipt.sessionId = fields.sessionId;
    if (fields.workspaceId !== undefined) receipt.workspaceId = fields.workspaceId;
    if (fields.runId !== undefined) receipt.runId = fields.runId;
    if (fields.clientMessageId !== undefined) {
      receipt.clientMessageId = fields.clientMessageId;
    }
    if (fields.sequence !== undefined) receipt.sequence = fields.sequence;
    return receipt;
  }

  private getSession(id: Id): SessionDetail {
    const session = this.sessions.get(id);
    if (!session) throw new DshDriverError('NOT_FOUND', '会话不存在');
    return session;
  }

  private requireActive(sessionId?: Id): { session: SessionDetail; run: Run } {
    const candidates =
      sessionId !== undefined
        ? [this.getSession(sessionId)]
        : [...this.sessions.values()];
    for (const session of candidates) {
      const run = session.activeRun;
      if (run && !isTerminalRunStatus(run.status)) return { session, run };
    }
    throw new DshDriverError('CONFLICT', '当前没有活动的运行');
  }

  private transitionRun(run: Run, to: RunStatus, at: string): void {
    if (run.status === to) return;
    if (!canTransitionRun(run.status, to)) {
      throw new DshDriverError('CONFLICT', `运行状态不能从 ${run.status} 变为 ${to}`);
    }
    run.status = to;
    run.updatedAt = at;
  }

  private ensureActivity(session: SessionDetail, at: string): Message {
    for (let index = session.messages.length - 1; index >= 0; index -= 1) {
      const message = session.messages[index];
      if (message?.role === 'assistant' && message.activity) return message;
    }
    const message: Message = {
      id: this.nextId('msg'),
      role: 'assistant',
      text: '',
      createdAt: at,
      activity: {
        id: this.nextId('act'),
        kind: 'task',
        label: '处理中',
        detail: '准备执行',
        state: 'running',
        expandable: true,
      },
    };
    session.messages.push(message);
    return message;
  }

  private setActivity(
    message: Message,
    label: string,
    detail: string,
    state: ActivityState,
  ): void {
    if (!message.activity) return;
    message.activity.label = label;
    message.activity.detail = detail;
    message.activity.state = state;
  }

  private addUserMessage(
    session: SessionDetail,
    text: string,
    mode: MessageMode,
    at: string,
  ): Message {
    const message: Message & { mode?: MessageMode } = {
      id: this.nextId('msg'),
      role: 'user',
      text,
      createdAt: at,
      mode,
    };
    session.messages.push(message);
    return message;
  }

  private toDriverError(input: FakeFailureInput): DshDriverError {
    if (input instanceof DshDriverError) {
      return new DshDriverError(input.code, input.message, input.retryable);
    }
    if (typeof input === 'string') {
      const code = (DSH_ERROR_CODES as readonly string[]).includes(input)
        ? (input as DshErrorCode)
        : 'DSH_UNAVAILABLE';
      return new DshDriverError(code);
    }
    if (input instanceof Error) {
      return new DshDriverError('DSH_UNAVAILABLE', 'DSH 当前不可用', true);
    }
    const code = (DSH_ERROR_CODES as readonly string[]).includes(input.code ?? '')
      ? (input.code as DshErrorCode)
      : 'DSH_UNAVAILABLE';
    const message =
      typeof input.message === 'string' && input.message.trim().length > 0
        ? input.message
        : undefined;
    const retryable =
      typeof input.retryable === 'boolean' ? input.retryable : undefined;
    return new DshDriverError(code, message, retryable);
  }

  async health(): Promise<DshHealth> {
    this.consumeFailure();
    return {
      status: 'ready',
      version: 'fake-0.1.0',
      checkedAt: this.now(),
      capabilities: [
        'sessions.read',
        'workspaces.read',
        'session.create',
        'session.message',
        'run.cancel',
        'run.answer_questions',
        'session.rename',
      ],
      unsupportedCapabilities: [],
    };
  }

  async listWorkspaces(): Promise<Workspace[]> {
    this.consumeFailure();
    return [...this.workspaces.values()].map((workspace) => structuredClone(workspace));
  }

  async createWorkspace(path: string, title: string): Promise<CommandReceipt> {
    this.consumeFailure();
    const parsed = parseDriverInput(
      createWorkspaceInputSchema,
      { path, title },
      'createWorkspace',
    );
    const workspaceId = this.nextId('workspace');
    const at = this.now();
    this.workspaces.set(workspaceId, { id: workspaceId, name: parsed.title });
    return this.makeReceipt('create_workspace', at, { workspaceId });
  }

  async listSessions(query = {}): Promise<SessionSummary[]> {
    this.consumeFailure();
    const parsed = parseDriverInput(listSessionsQuerySchema, query, 'listSessions');
    const offset = parsed.cursor === undefined ? 0 : parseCursor(parsed.cursor);
    const limit = parsed.limit ?? 50;
    const summaries = [...this.sessions.values()]
      .filter(
        (session) =>
          parsed.workspaceId === undefined ||
          session.summary.workspace.id === parsed.workspaceId,
      )
      .map((session) => structuredClone(session.summary))
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
      );
    return summaries.slice(offset, offset + limit);
  }

  async readSession(id: Id): Promise<SessionDetail> {
    this.consumeFailure();
    const parsed = parseDriverInput(readSessionInputSchema, { sessionId: id }, 'readSession');
    return structuredClone(this.getSession(parsed.sessionId));
  }

  private readonly stepCounts = new Map<Id, number>();

  async sendMessage(
    sessionId: Id,
    input: Parameters<DshDriver['sendMessage']>[1],
  ): Promise<SendMessageReceipt> {
    this.consumeFailure();
    const parsed = parseDriverInput(sendMessageInputSchema, input, 'sendMessage');
    const session = this.getSession(
      parseDriverInput(readSessionInputSchema, { sessionId }, 'sendMessage').sessionId,
    );
    const fingerprint = JSON.stringify({
      sessionId: session.summary.id,
      clientMessageId: parsed.clientMessageId,
      text: parsed.text,
      mode: parsed.mode,
      expectedRunId: parsed.expectedRunId ?? null,
      expectedSequence: parsed.expectedSequence,
    });
    const cached = this.sendCache.get(parsed.clientMessageId);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new DshDriverError('CONFLICT', 'clientMessageId 已被用于不同请求');
      }
      return structuredClone(cached.receipt);
    }
    if (parsed.expectedSequence !== session.sequence) {
      throw new DshDriverError('CONFLICT', '会话状态已变化，请刷新后重试');
    }
    const active =
      session.activeRun && !isTerminalRunStatus(session.activeRun.status)
        ? session.activeRun
        : undefined;
    if ((active?.id ?? undefined) !== parsed.expectedRunId) {
      throw new DshDriverError('CONFLICT', '当前运行已变化，请刷新后重试');
    }
    const at = this.now();
    let run: Run;
    if (active) {
      run = active;
      run.updatedAt = at;
      this.addUserMessage(session, parsed.text, parsed.mode, at);
      this.bump(session, at, parsed.mode === 'steer' ? '已追加指令' : '已追加消息', 'running');
    } else {
      run = {
        id: this.nextId('run'),
        sessionId: session.summary.id,
        status: 'running',
        startedAt: at,
        updatedAt: at,
      };
      this.runs.set(run.id, run);
      session.activeRun = run;
      this.addUserMessage(session, parsed.text, parsed.mode, at);
      session.messages.push({
        id: this.nextId('msg'),
        role: 'assistant',
        text: '',
        createdAt: at,
        activity: {
          id: this.nextId('act'),
          kind: 'task',
          label: '处理中',
          detail: '准备执行',
          state: 'running',
          expandable: true,
        },
      });
      this.bump(session, at, parsed.mode === 'steer' ? '已追加指令' : '正在处理', 'running');
    }
    const receipt: SendMessageReceipt = {
      action: 'send_message',
      sessionId: session.summary.id,
      runId: run.id,
      clientMessageId: parsed.clientMessageId,
      acceptedAt: at,
      sequence: session.sequence,
    };
    this.sendCache.set(parsed.clientMessageId, {
      fingerprint,
      receipt: structuredClone(receipt),
    });
    this.applyCounts.set(
      parsed.clientMessageId,
      (this.applyCounts.get(parsed.clientMessageId) ?? 0) + 1,
    );
    return receipt;
  }

  applyCount(clientMessageId: string): number {
    return this.applyCounts.get(clientMessageId) ?? 0;
  }

  queueFailure(error: FakeFailureInput): void {
    this.queuedFailures.push(this.toDriverError(error));
  }

  private activeRunEntry(): { session: SessionDetail; run: Run } | undefined {
    for (const session of this.sessions.values()) {
      const run = session.activeRun;
      if (run && !isTerminalRunStatus(run.status)) return { session, run };
    }
    return undefined;
  }

  step(): void {
    const { session, run } = this.requireActive();
    if (run.status !== 'running' && run.status !== 'starting') {
      throw new DshDriverError('CONFLICT', '当前运行不在处理中');
    }
    const at = this.now();
    if (run.status === 'starting') this.transitionRun(run, 'running', at);
    const count = (this.stepCounts.get(run.id) ?? 0) + 1;
    this.stepCounts.set(run.id, count);
    const stages = [
      { label: '读取上下文', detail: '正在读取会话上下文' },
      { label: '分析问题', detail: '正在分析用户请求' },
      { label: '生成结果', detail: '正在生成回复内容' },
    ] as const;
    const stage = stages[(count - 1) % stages.length]!;
    this.setActivity(this.ensureActivity(session, at), stage.label, stage.detail, 'running');
    run.updatedAt = at;
    run.summary = stage.label;
    this.bump(session, at, stage.detail, 'running');
  }

  advanceToWaiting(questions: Question[]): void {
    const { session, run } = this.requireActive();
    const at = this.now();
    const stored = this.questionVersions.get(session.summary.id) ?? 0;
    const incoming = questions.length > 0 ? questions[0]!.version : 0;
    const version = Number.isSafeInteger(incoming) && incoming > stored ? incoming : stored + 1;
    session.pendingQuestions = questions.map((question) => ({
      ...structuredClone(question),
      version,
    }));
    this.questionVersions.set(session.summary.id, version);
    if (run.status === 'waiting_input') run.updatedAt = at;
    else this.transitionRun(run, 'waiting_input', at);
    this.setActivity(this.ensureActivity(session, at), '等待回答', '需要确认一些问题', 'running');
    this.bump(session, at, '等待你的回答', 'waiting_input');
  }

  finishRun(): void {
    const active = this.activeRunEntry();
    if (!active) return;
    const { session, run } = active;
    const at = this.now();
    this.transitionRun(run, 'completed', at);
    run.summary = '任务已完成';
    this.setActivity(this.ensureActivity(session, at), '已完成', '任务已处理完成', 'done');
    delete session.activeRun;
    this.bump(session, at, '已完成', 'idle');
  }

  failRun(): void {
    const active = this.activeRunEntry();
    if (!active) return;
    const { session, run } = active;
    const at = this.now();
    this.transitionRun(run, 'failed', at);
    run.failure = { message: '运行失败', retryable: true };
    this.setActivity(this.ensureActivity(session, at), '运行失败', '任务执行失败', 'failed');
    delete session.activeRun;
    this.bump(session, at, '运行失败', 'failed');
  }

  async createSession(workspaceId: Id, prompt: string, title?: string): Promise<CommandReceipt> {
    this.consumeFailure();
    const rawInput = title === undefined ? { workspaceId, prompt } : { workspaceId, prompt, title };
    const parsed = parseDriverInput(createSessionInputSchema, rawInput, 'createSession');
    const workspace = this.workspaces.get(parsed.workspaceId);
    if (!workspace) throw new DshDriverError('NOT_FOUND', '工作区不存在');
    const at = this.now();
    const sessionId = this.nextId('session');
    const runId = this.nextId('run');
    const session: SessionDetail = {
      summary: {
        id: sessionId,
        title: parsed.title ?? titleFromPrompt(parsed.prompt),
        workspace: structuredClone(workspace),
        status: 'running',
        updatedAt: at,
        lastActivity: '正在处理',
        sequence: 0,
      },
      messages: [],
      sequence: 0,
    };
    const run: Run = {
      id: runId,
      sessionId,
      status: 'running',
      startedAt: at,
      updatedAt: at,
    };
    session.activeRun = run;
    this.addUserMessage(session, parsed.prompt, 'followup', at);
    this.ensureActivity(session, at);
    this.bump(session, at, '正在处理', 'running');
    this.sessions.set(sessionId, session);
    this.runs.set(runId, run);
    return this.makeReceipt('create_session', at, {
      sessionId,
      runId,
      sequence: session.sequence,
    });
  }

  async cancelRun(runId: Id, expectedSessionId: Id): Promise<CommandReceipt> {
    this.consumeFailure();
    const parsed = parseDriverInput(
      cancelRunInputSchema,
      { runId, expectedSessionId },
      'cancelRun',
    );
    const session = this.getSession(parsed.expectedSessionId);
    const run = this.runs.get(parsed.runId);
    if (!run) throw new DshDriverError('NOT_FOUND', '运行不存在');
    if (run.sessionId !== session.summary.id) {
      throw new DshDriverError('CONFLICT', '运行不属于当前会话');
    }
    const at = this.now();
    if (isTerminalRunStatus(run.status)) {
      return this.makeReceipt('cancel_run', at, {
        sessionId: session.summary.id,
        runId: run.id,
        sequence: session.sequence,
      });
    }
    if (session.activeRun?.id !== run.id) {
      throw new DshDriverError('CONFLICT', '当前运行已变化');
    }
    if (run.status !== 'cancelling') {
      this.transitionRun(run, 'cancelling', at);
    }
    this.transitionRun(run, 'cancelled', at);
    run.summary = '已取消';
    delete session.activeRun;
    delete session.pendingQuestions;
    this.setActivity(this.ensureActivity(session, at), '已取消', '任务已取消', 'done');
    this.bump(session, at, '已停止', 'idle');
    return this.makeReceipt('cancel_run', at, {
      sessionId: session.summary.id,
      runId: run.id,
      sequence: session.sequence,
    });
  }

  async answerQuestions(
    runId: Id,
    sessionId: Id,
    questionVersion: number,
    answers: Parameters<DshDriver['answerQuestions']>[3],
  ): Promise<CommandReceipt> {
    this.consumeFailure();
    const parsed = parseDriverInput(
      answerQuestionsInputSchema,
      { runId, sessionId, questionVersion, answers },
      'answerQuestions',
    );
    const session = this.getSession(parsed.sessionId);
    const run = this.runs.get(parsed.runId);
    if (!run) throw new DshDriverError('NOT_FOUND', '运行不存在');
    if (run.sessionId !== session.summary.id) {
      throw new DshDriverError('CONFLICT', '运行不属于当前会话');
    }
    const questions = session.pendingQuestions ?? [];
    const currentVersion = this.questionVersions.get(session.summary.id) ?? 0;
    if (
      session.activeRun?.id !== run.id ||
      run.status !== 'waiting_input' ||
      questions.length === 0 ||
      parsed.questionVersion !== currentVersion
    ) {
      throw new DshDriverError('CONFLICT', '当前没有问题等待回答');
    }
    const normalizedAnswers: QuestionAnswer[] = parsed.answers.map((answer) => {
      const normalized: QuestionAnswer = { questionId: answer.questionId };
      if (answer.optionIds !== undefined) normalized.optionIds = answer.optionIds;
      if (answer.text !== undefined) normalized.text = answer.text;
      if (answer.skip !== undefined) normalized.skip = answer.skip;
      return normalized;
    });
    const validation = validateQuestionAnswers(questions, normalizedAnswers);
    if (!validation.ok) throw new DshDriverError('VALIDATION', validation.message);
    const at = this.now();
    const history = this.submittedAnswers.get(session.summary.id) ?? [];
    history.push({
      questionVersion: parsed.questionVersion,
      answers: structuredClone(normalizedAnswers),
    });
    this.submittedAnswers.set(session.summary.id, history);
    delete session.pendingQuestions;
    this.transitionRun(run, 'running', at);
    this.setActivity(
      this.ensureActivity(session, at),
      '继续处理',
      '已收到回答，继续执行',
      'running',
    );
    run.summary = '继续处理';
    this.bump(session, at, '已收到回答', 'running');
    return this.makeReceipt('answer_questions', at, {
      sessionId: session.summary.id,
      runId: run.id,
      sequence: session.sequence,
    });
  }

  async renameSession(id: Id, title: string): Promise<CommandReceipt> {
    this.consumeFailure();
    const parsed = parseDriverInput(
      renameSessionInputSchema,
      { sessionId: id, title },
      'renameSession',
    );
    const session = this.getSession(parsed.sessionId);
    const at = this.now();
    session.summary.title = parsed.title;
    this.bump(session, at, '已重命名会话');
    return this.makeReceipt('rename_session', at, {
      sessionId: session.summary.id,
      sequence: session.sequence,
    });
  }
}
