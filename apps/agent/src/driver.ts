import { z } from 'zod';
import { isAbsolute } from 'node:path';
import {
  MESSAGE_MODES,
  validateMessageText,
  validateTitle,
  MAX_MESSAGE_TEXT_LENGTH,
} from '@helm/shared';
import type {
  AgentAction,
  ApiError,
  DshInfo,
  Id,
  IsoDateTime,
  Message,
  Question,
  Run,
  SessionDetail,
  SessionSummary,
  Workspace,
} from '@helm/shared';

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export const DSH_ERROR_CODES = [
  'DSH_UNAVAILABLE',
  'DSH_UNSUPPORTED',
  'NOT_FOUND',
  'CONFLICT',
  'VALIDATION',
  'DSH_TIMEOUT',
] as const;

export type DshErrorCode = (typeof DSH_ERROR_CODES)[number];

const DSH_ERROR_DEFAULTS: Readonly<
  Record<DshErrorCode, { message: string; retryable: boolean }>
> = {
  DSH_UNAVAILABLE: { message: 'DSH 当前不可用', retryable: true },
  DSH_UNSUPPORTED: { message: '当前 DSH 版本不支持该操作', retryable: false },
  NOT_FOUND: { message: '目标资源不存在', retryable: false },
  CONFLICT: { message: '目标状态已变化，请刷新后重试', retryable: false },
  VALIDATION: { message: '请求参数校验失败', retryable: false },
  DSH_TIMEOUT: { message: 'DSH 操作超时', retryable: true },
};

/**
 * Driver-level failure with a stable public shape. `message` is intended for
 * callers and must describe the public failure only; raw DSH stdout/stderr or
 * other internal process output must never be attached to this error.
 */
export class DshDriverError extends Error {
  readonly code: DshErrorCode;
  readonly retryable: boolean;

  constructor(code: DshErrorCode, message?: string, retryable?: boolean) {
    const defaults = DSH_ERROR_DEFAULTS[code];
    super(message ?? defaults.message);
    this.name = 'DshDriverError';
    this.code = code;
    this.retryable = retryable ?? defaults.retryable;
  }

  /** Stable error envelope suitable for returning over the agent protocol. */
  toApiError(): ApiError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}

export function isDshDriverError(value: unknown): value is DshDriverError {
  if (value instanceof DshDriverError) return true;
  // The plugin host bundles its own copy of this module, while embedders such as
  // the live test service can inject a driver compiled from another copy. A
  // bundled RpcExecutor must still recognise that driver's errors by their
  // public shape; otherwise every DSH-level failure degrades to INTERNAL_ERROR
  // and the relay records the command as "uncertain" instead of "rejected".
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    retryable?: unknown;
    toApiError?: unknown;
  };
  return (
    candidate.name === 'DshDriverError' &&
    typeof candidate.code === 'string' &&
    (DSH_ERROR_CODES as readonly string[]).includes(candidate.code) &&
    typeof candidate.message === 'string' &&
    typeof candidate.retryable === 'boolean' &&
    typeof candidate.toApiError === 'function'
  );
}

/* -------------------------------------------------------------------------- */
/* Validation primitives                                                       */
/* -------------------------------------------------------------------------- */

function isNonBlank(value: string): boolean {
  return value.trim().length > 0;
}

function isCodePointLengthWithin(value: string, maxLength: number): boolean {
  return [...value].length <= maxLength;
}

function nonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** IDs are opaque: validate without trimming or rewriting the value. */
export const idSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(isNonBlank, { message: 'ID 不能为空白' });

export const clientMessageIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(isNonBlank, { message: 'clientMessageId 不能为空白' });

export const messageTextSchema = z.string().superRefine((value, ctx) => {
  const result = validateMessageText(value);
  if (!result.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
  }
});

export const sessionTitleSchema = z.string().superRefine((value, ctx) => {
  const result = validateTitle(value);
  if (!result.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
  }
});

export const messageModeSchema = z.enum(MESSAGE_MODES);

export const questionVersionSchema = z
  .number()
  .refine(nonNegativeSafeInteger, { message: 'questionVersion 必须是非负安全整数' });

export const questionAnswerSchema = z
  .object({
    questionId: idSchema,
    optionIds: z.array(idSchema).max(100).optional(),
    text: z
      .string()
      .refine((value) => isCodePointLengthWithin(value, MAX_MESSAGE_TEXT_LENGTH), {
        message: `回答文本不能超过 ${MAX_MESSAGE_TEXT_LENGTH} 个字符`,
      })
      .optional(),
    skip: z.literal(true).optional(),
  })
  .strict()
  .superRefine((answer, ctx) => {
    const optionIds = answer.optionIds ?? [];
    const text = answer.text ?? '';
    const hasOptions = optionIds.length > 0;
    const hasText = text.trim().length > 0;

    if (answer.skip === true) {
      if (hasOptions || hasText) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '跳过不能同时提交选项或文本',
          path: ['skip'],
        });
      }
      return;
    }

    const seen = new Set<string>();
    for (const optionId of optionIds) {
      if (seen.has(optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '同一选项不能重复选择',
          path: ['optionIds'],
        });
        break;
      }
      seen.add(optionId);
    }

    if (!hasOptions && !hasText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '回答不能为空；如不回答请显式跳过',
      });
    }
  });

export const questionAnswersSchema = z
  .array(questionAnswerSchema)
  .min(1)
  .max(100)
  .superRefine((answers, ctx) => {
    const seen = new Set<string>();
    answers.forEach((answer, index) => {
      if (seen.has(answer.questionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '同一个问题不能重复回答',
          path: [index, 'questionId'],
        });
      }
      seen.add(answer.questionId);
    });
  });

/* -------------------------------------------------------------------------- */
/* Driver inputs                                                               */
/* -------------------------------------------------------------------------- */

export const listSessionsQuerySchema = z
  .object({
    workspaceId: idSchema.optional(),
    cursor: z
      .string()
      .min(1)
      .max(1024)
      .refine(isNonBlank, { message: 'cursor 不能为空白' })
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional(),
  })
  .strict();

export const readSessionInputSchema = z.object({ sessionId: idSchema }).strict();

export const sendMessageInputSchema = z
  .object({
    clientMessageId: clientMessageIdSchema,
    text: messageTextSchema,
    mode: messageModeSchema,
    expectedRunId: idSchema.optional(),
    expectedSequence: z
      .number()
      .refine(nonNegativeSafeInteger, { message: 'expectedSequence 必须是非负安全整数' }),
  })
  .strict();

export const createSessionInputSchema = z
  .object({
    workspaceId: idSchema,
    prompt: messageTextSchema,
    title: sessionTitleSchema.optional(),
  })
  .strict();

export const createWorkspaceInputSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1, { message: '工作区路径不能为空' })
      .max(1024, { message: '工作区路径过长' })
      .refine((value) => !/[\0\r\n]/.test(value), { message: '工作区路径包含控制字符' })
      .refine((value) => isAbsolute(value), { message: '工作区路径必须是电脑上的绝对路径' })
      .refine(
        (value) => !value.split(/[\\/]/).includes('..'),
        { message: '工作区路径不能包含 ..' },
      ),
    title: sessionTitleSchema,
  })
  .strict();

export const cancelRunInputSchema = z
  .object({
    runId: idSchema,
    expectedSessionId: idSchema,
  })
  .strict();

export const answerQuestionsInputSchema = z
  .object({
    runId: idSchema,
    sessionId: idSchema,
    questionVersion: questionVersionSchema,
    answers: questionAnswersSchema,
  })
  .strict();

export const renameSessionInputSchema = z
  .object({
    sessionId: idSchema,
    title: sessionTitleSchema,
  })
  .strict();

export type ListSessionsQuery = z.infer<typeof listSessionsQuerySchema>;
export type ReadSessionInput = z.infer<typeof readSessionInputSchema>;
export type SendMessageInput = z.infer<typeof sendMessageInputSchema>;
export type CreateSessionInput = z.infer<typeof createSessionInputSchema>;
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceInputSchema>;
export type CancelRunInput = z.infer<typeof cancelRunInputSchema>;
export type QuestionAnswerInput = z.infer<typeof questionAnswerSchema>;
export type QuestionAnswersInput = z.infer<typeof questionAnswersSchema>;
export type AnswerQuestionsInput = z.infer<typeof answerQuestionsInputSchema>;
export type RenameSessionInput = z.infer<typeof renameSessionInputSchema>;

/**
 * Shared input validation entry point for real and fake drivers. Never echoes
 * the rejected value in the thrown error.
 */
export function parseDriverInput<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
  label: string,
): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    const detail = issue?.message ?? '校验失败';
    throw new DshDriverError('VALIDATION', `${label} 输入无效：${path}${detail}`);
  }
  return parsed.data;
}

/* -------------------------------------------------------------------------- */
/* Driver-local snapshots and results                                          */
/* -------------------------------------------------------------------------- */

export interface DshHealth extends DshInfo {
  checkedAt: IsoDateTime;
  /**
   * 真实驱动上已实测确认回执格式的能力列表；灰名单能力不得被当成可用。
   * fake 驱动可省略（视为由协议固定契约覆盖）。
   */
  capabilities?: string[];
  /** 驱动明确声明当前不可用的能力（真实 CLI 未验证或输出无法确认）。 */
  unsupportedCapabilities?: string[];
}

/** Field semantics match the shared domain models and PROTOCOL. */
export type WorkspaceSnapshot = Workspace;
export type MessageSnapshot = Message;
export type RunSnapshot = Run;
export type QuestionSnapshot = Question;
export type SessionSnapshot = SessionDetail;

/**
 * Acknowledgement for a mutating driver operation. `clientMessageId` is
 * optional for operations that do not carry one and, when present, must be
 * echoed verbatim without trimming or regeneration.
 */
export interface CommandReceipt {
  action: AgentAction;
  sessionId?: Id;
  workspaceId?: Id;
  runId?: Id;
  clientMessageId?: string;
  acceptedAt: IsoDateTime;
  sequence?: number;
}

export type SendMessageReceipt = CommandReceipt & {
  action: 'send_message';
  sessionId: Id;
  clientMessageId: string;
};

/* -------------------------------------------------------------------------- */
/* Driver contract                                                             */
/* -------------------------------------------------------------------------- */

export interface DshDriver {
  health(): Promise<DshHealth>;

  listWorkspaces(): Promise<WorkspaceSnapshot[]>;

  createWorkspace(path: string, title: string): Promise<CommandReceipt>;

  listSessions(query?: ListSessionsQuery): Promise<SessionSummary[]>;

  readSession(id: Id): Promise<SessionSnapshot>;

  sendMessage(sessionId: Id, input: SendMessageInput): Promise<SendMessageReceipt>;

  createSession(workspaceId: Id, prompt: string, title?: string): Promise<CommandReceipt>;

  cancelRun(runId: Id, expectedSessionId: Id): Promise<CommandReceipt>;

  answerQuestions(
    runId: Id,
    sessionId: Id,
    questionVersion: number,
    answers: QuestionAnswerInput[],
  ): Promise<CommandReceipt>;

  renameSession(id: Id, title: string): Promise<CommandReceipt>;
}
