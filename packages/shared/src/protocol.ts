import {
  AGENT_ACTIONS,
  COMMAND_STATES,
  RUN_STATUSES,
  type AgentAction,
  type CommandState,
  type Question,
  type QuestionAnswer,
  type RunStatus,
} from './types.js';

/** Protocol limits. Enforced by relay and web, not only by HTML maxlength. */
export const MAX_MESSAGE_TEXT_LENGTH = 12_000;
export const MAX_TITLE_LENGTH = 120;
export const MAX_DEVICE_NAME_LENGTH = 60;

export const RUN_TERMINAL_STATUSES: readonly RunStatus[] = [
  'cancelled',
  'completed',
  'failed',
];

export const COMMAND_TERMINAL_STATES: readonly CommandState[] = [
  'applied',
  'rejected',
];

const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  starting: ['running', 'waiting_input', 'cancelling', 'cancelled', 'failed'],
  running: ['waiting_input', 'cancelling', 'completed', 'failed'],
  waiting_input: ['running', 'cancelling', 'completed', 'failed'],
  cancelling: ['cancelled', 'failed'],
  cancelled: [],
  completed: [],
  failed: [],
};

const COMMAND_TRANSITIONS: Readonly<Record<CommandState, readonly CommandState[]>> = {
  queued: ['delivered', 'applying', 'rejected', 'uncertain'],
  delivered: ['applying', 'rejected', 'uncertain'],
  applying: ['applied', 'rejected', 'uncertain'],
  applied: [],
  rejected: [],
  uncertain: ['applied', 'rejected'],
};

/** Runtime-safe set membership for untrusted wire values. */
export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value);
}

export function isCommandState(value: unknown): value is CommandState {
  return typeof value === 'string' && (COMMAND_STATES as readonly string[]).includes(value);
}

export function isAgentAction(value: unknown): value is AgentAction {
  return typeof value === 'string' && (AGENT_ACTIONS as readonly string[]).includes(value);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return RUN_TERMINAL_STATUSES.includes(status);
}

export function isTerminalCommandState(state: CommandState): boolean {
  return COMMAND_TERMINAL_STATES.includes(state);
}

/** True only when `from` is non-terminal and `to` is an allowed next state. */
export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  if (isTerminalRunStatus(from)) return false;
  return RUN_TRANSITIONS[from].includes(to);
}

/** True only when `from` is non-terminal and `to` is an allowed next state. */
export function canTransitionCommand(from: CommandState, to: CommandState): boolean {
  if (isTerminalCommandState(from)) return false;
  return COMMAND_TRANSITIONS[from].includes(to);
}

/* -------------------------------------------------------------------------- */
/* Length and field validation                                                */
/* -------------------------------------------------------------------------- */

export interface ValidationOk {
  ok: true;
}

export interface ValidationFailure {
  ok: false;
  code: string;
  message: string;
}

export type ValidationResult = ValidationOk | ValidationFailure;

function isStringWithin(value: unknown, maxLength: number, allowEmpty: boolean): value is string {
  if (typeof value !== 'string') return false;
  if (!allowEmpty && value.trim().length === 0) return false;
  // Count Unicode code points so CJK and emoji are not under-counted by UTF-16 length.
  return [...value].length <= maxLength;
}

export function validateMessageText(value: unknown): ValidationResult {
  if (!isStringWithin(value, MAX_MESSAGE_TEXT_LENGTH, false)) {
    return {
      ok: false,
      code: 'INVALID_MESSAGE_TEXT',
      message: `消息正文不能为空且不能超过 ${MAX_MESSAGE_TEXT_LENGTH} 个字符`,
    };
  }
  return { ok: true };
}

export function validateTitle(value: unknown): ValidationResult {
  if (!isStringWithin(value, MAX_TITLE_LENGTH, false)) {
    return {
      ok: false,
      code: 'INVALID_TITLE',
      message: `标题不能为空且不能超过 ${MAX_TITLE_LENGTH} 个字符`,
    };
  }
  return { ok: true };
}

export function validateDeviceName(value: unknown): ValidationResult {
  if (!isStringWithin(value, MAX_DEVICE_NAME_LENGTH, false)) {
    return {
      ok: false,
      code: 'INVALID_DEVICE_NAME',
      message: `设备名不能为空且不能超过 ${MAX_DEVICE_NAME_LENGTH} 个字符`,
    };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Question answers                                                           */
/* -------------------------------------------------------------------------- */

export interface QuestionAnswerFailure extends ValidationFailure {
  /** The question that caused the failure, or an empty string for payload-wide errors. */
  questionId: string;
}

export type QuestionAnswerValidationResult = ValidationOk | QuestionAnswerFailure;

function fail(code: string, message: string, questionId = ''): QuestionAnswerFailure {
  return { ok: false, code, message, questionId };
}

/**
 * Validate one answer against the question definition and protocol rules.
 *
 * - `skip: true` is the only representation of skipping; no implicit empty skip.
 * - A single-choice question takes at most one option.
 * - Multiple-choice questions reject duplicate option ids.
 * - Option ids must exist in `question.options`; text is only accepted when
 *   `allowText` is true.
 * - At least one option or non-blank text is required unless the answer is skipped.
 */
export function validateQuestionAnswer(
  question: Question,
  answer: QuestionAnswer,
): QuestionAnswerValidationResult {
  if (answer.questionId !== question.id) {
    return fail('QUESTION_MISMATCH', '回答不属于当前问题', answer.questionId);
  }

  const optionIdsRaw: unknown = answer.optionIds;
  const textRaw: unknown = answer.text;
  const skipRaw: unknown = answer.skip;

  if (skipRaw !== undefined && skipRaw !== true) {
    return fail('INVALID_SKIP', '跳过必须使用显式字段 skip: true', question.id);
  }

  if (optionIdsRaw !== undefined && !Array.isArray(optionIdsRaw)) {
    return fail('INVALID_OPTIONS', 'optionIds 必须是字符串数组', question.id);
  }
  if (textRaw !== undefined && typeof textRaw !== 'string') {
    return fail('INVALID_TEXT', '文本回答必须是字符串', question.id);
  }

  const optionIds = (optionIdsRaw ?? []) as unknown[];
  const text = (textRaw ?? '') as string;
  const hasOptions = optionIds.length > 0;
  const hasText = text.trim().length > 0;

  if (skipRaw === true) {
    if (hasOptions || hasText) {
      return fail('SKIP_CONFLICTS_WITH_ANSWER', '跳过不能同时提交选项或文本', question.id);
    }
    return { ok: true };
  }

  for (const optionId of optionIds) {
    if (typeof optionId !== 'string' || optionId.length === 0) {
      return fail('INVALID_OPTIONS', '选项 ID 必须是非空字符串', question.id);
    }
  }

  const knownOptionIds = new Set((question.options ?? []).map((option) => option.id));
  const seen = new Set<string>();
  for (const optionId of optionIds as string[]) {
    if (seen.has(optionId)) {
      return fail('DUPLICATE_OPTION', '同一选项不能重复选择', question.id);
    }
    seen.add(optionId);
    if (!knownOptionIds.has(optionId)) {
      return fail('UNKNOWN_OPTION', '所选选项不属于当前问题', question.id);
    }
  }

  if (!question.multiple && optionIds.length > 1) {
    return fail('SINGLE_OPTION_LIMIT', '单选题最多只能选择一个选项', question.id);
  }

  if (hasText) {
    if (!question.allowText) {
      return fail('TEXT_NOT_ALLOWED', '当前问题不允许文本回答', question.id);
    }
    if ([...text].length > MAX_MESSAGE_TEXT_LENGTH) {
      return fail(
        'ANSWER_TEXT_TOO_LONG',
        `回答文本不能超过 ${MAX_MESSAGE_TEXT_LENGTH} 个字符`,
        question.id,
      );
    }
  }

  if (!hasOptions && !hasText) {
    return fail('EMPTY_ANSWER', '回答不能为空；如不回答请显式跳过', question.id);
  }

  return { ok: true };
}

/**
 * Validate the complete answer submission for the current waiting questions.
 * Every pending question must receive exactly one answer object; skipping is
 * explicit via `skip: true`. Empty submissions and unknown questions fail.
 */
export function validateQuestionAnswers(
  questions: readonly Question[],
  answers: readonly QuestionAnswer[],
): QuestionAnswerValidationResult {
  if (!Array.isArray(answers) || answers.length === 0) {
    return fail('EMPTY_ANSWERS', '至少需要回答或显式跳过一个问题');
  }

  const byId = new Map(questions.map((question) => [question.id, question]));
  const answered = new Set<string>();

  for (const answer of answers) {
    if (typeof answer?.questionId !== 'string') {
      return fail('INVALID_ANSWER', '回答缺少 questionId');
    }
    const question = byId.get(answer.questionId);
    if (!question) {
      return fail('UNKNOWN_QUESTION', '回答的问题不是当前待回答问题', answer.questionId);
    }
    if (answered.has(answer.questionId)) {
      return fail('DUPLICATE_QUESTION', '同一个问题不能重复回答', answer.questionId);
    }
    answered.add(answer.questionId);
    const result = validateQuestionAnswer(question, answer);
    if (!result.ok) return result;
  }

  for (const question of questions) {
    if (!answered.has(question.id)) {
      return fail('MISSING_ANSWER', '每个待回答问题都需要回答或显式跳过', question.id);
    }
  }

  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Session event sequencing                                                   */
/* -------------------------------------------------------------------------- */

export type SessionEventDecision = 'apply' | 'duplicate' | 'gap';

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * Classify an incoming session event against the locally applied sequence.
 *
 * - `apply`: exactly the next sequence (`incoming === local + 1`).
 * - `duplicate`: already applied or stale (`incoming <= local`), ignore it.
 * - `gap`: more than one step ahead (`incoming > local + 1`); fetch detail now.
 */
export function classifySessionEvent(
  localSequence: number,
  incomingSequence: number,
): SessionEventDecision {
  assertNonNegativeInteger(localSequence, 'localSequence');
  assertNonNegativeInteger(incomingSequence, 'incomingSequence');
  if (incomingSequence === localSequence + 1) return 'apply';
  if (incomingSequence <= localSequence) return 'duplicate';
  return 'gap';
}
