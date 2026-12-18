import { createHash } from 'node:crypto';
import {
  MESSAGE_MODES,
  isAgentAction,
  type AgentAction,
  type ApiError,
  type MessageMode,
  type RpcRequest,
  type RpcResult,
  type RpcResultError,
  type RpcResultOk,
} from '@helm/shared';
import type { CommandResultStore, StoredCommandResult } from './command-store.js';
import {
  isDshDriverError,
  type DshDriver,
  type QuestionAnswersInput,
} from './driver.js';

type Outcome = { ok: true; result: unknown } | { ok: false; error: ApiError };

const INTERNAL_ERROR: ApiError = { code: 'INTERNAL_ERROR', message: '内部错误', retryable: false };

function makeError(code: string, message: string, retryable = false): ApiError {
  return { code, message, retryable };
}

function conflictError(): ApiError {
  return makeError('CONFLICT', '同一 commandId 的请求内容不一致');
}

function errorResult(requestId: string, commandId: string, error: ApiError): RpcResultError {
  return { type: 'rpc.result', requestId, commandId, ok: false, error };
}

function toRpcResult(requestId: string, commandId: string, outcome: Outcome): RpcResult {
  if (!outcome.ok) return errorResult(requestId, commandId, outcome.error);
  const ok: RpcResultOk = { type: 'rpc.result', requestId, commandId, ok: true, result: outcome.result };
  return ok;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item) ?? null);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const normalized = canonicalize(source[key]);
      if (normalized !== undefined) sorted[key] = normalized;
    }
    return sorted;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  return value;
}

/** SHA-256 over key-sorted `{ action, payload }`; the payload body is never stored. */
export function fingerprintOf(action: AgentAction, payload: unknown): string {
  const canonical = JSON.stringify({ action, payload: canonicalize(payload) });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

class PayloadError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

class PayloadReader {
  constructor(private readonly source: Record<string, unknown>) {}

  requiredString(key: string): string {
    const value = this.source[key];
    if (typeof value !== 'string') throw new PayloadError(`${key} 缺失或类型错误`);
    return value;
  }
  optionalString(key: string): string | undefined {
    const value = this.source[key];
    if (value === undefined || typeof value === 'string') return value;
    throw new PayloadError(`${key} 类型错误`);
  }

  requiredNumber(key: string): number {
    const value = this.source[key];
    if (typeof value !== 'number') throw new PayloadError(`${key} 缺失或类型错误`);
    return value;
  }
  requiredAnswers(key: string): QuestionAnswersInput {
    const value = this.source[key];
    if (!Array.isArray(value)) throw new PayloadError(`${key} 缺失或类型错误`);
    return value as QuestionAnswersInput;
  }
  requiredMode(key: string): MessageMode {
    const value = this.requiredString(key);
    if (!(MESSAGE_MODES as readonly string[]).includes(value)) {
      throw new PayloadError(`${key} 取值无效`);
    }
    return value as MessageMode;
  }
}

export interface RpcExecutorOptions {
  driver: DshDriver;
  store: CommandResultStore;
  clock?: () => string;
}

interface InFlightEntry {
  fingerprint: string;
  promise: Promise<Outcome>;
}

interface ParsedRequest {
  requestId: string;
  commandId: string;
  action: AgentAction;
  payload: Record<string, unknown>;
}

function restoreOutcome(entry: StoredCommandResult): Outcome {
  if (entry.ok) return { ok: true, result: entry.result };
  const error = entry.error;
  const valid =
    error !== undefined &&
    typeof error.code === 'string' &&
    typeof error.message === 'string' &&
    typeof error.retryable === 'boolean';
  if (!valid) return { ok: false, error: { ...INTERNAL_ERROR } };
  return {
    ok: false,
    error: { code: error.code, message: error.message, retryable: error.retryable },
  };
}

/**
 * Whitelisted RPC executor: only the seven shared AgentActions are accepted and
 * rejections are returned in the shared RpcResult error shape. The only path
 * that rejects `execute` is a store failure after a successful apply, which the
 * connection layer must mark uncertain instead of a plain failure.
 */
export class RpcExecutor {
  private readonly driver: DshDriver;
  private readonly store: CommandResultStore;
  private readonly clock: () => string;
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(options: RpcExecutorOptions) {
    this.driver = options.driver;
    this.store = options.store;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  async execute(request: RpcRequest): Promise<RpcResult> {
    const raw = request as unknown as Record<string, unknown> | null | undefined;
    const rawRequestId = raw?.requestId;
    const rawCommandId = raw?.commandId;
    const requestId = typeof rawRequestId === 'string' ? rawRequestId : '';
    const commandId = typeof rawCommandId === 'string' ? rawCommandId : '';

    if (!nonBlankString(rawRequestId) || !nonBlankString(rawCommandId)) {
      return errorResult(
        requestId,
        commandId,
        makeError('INVALID_REQUEST', '请求缺少 requestId 或 commandId'),
      );
    }

    const rawAction = raw?.action;
    if (!isAgentAction(rawAction)) {
      return errorResult(requestId, commandId, makeError('UNKNOWN_ACTION', '不支持的动作'));
    }

    const rawPayload = raw?.payload;
    if (!isPlainObject(rawPayload)) {
      return errorResult(requestId, commandId, makeError('INVALID_REQUEST', 'payload 必须是对象'));
    }

    const parsed: ParsedRequest = { requestId, commandId, action: rawAction, payload: rawPayload };

    let fingerprint: string;
    try {
      fingerprint = fingerprintOf(parsed.action, parsed.payload);
    } catch {
      return errorResult(requestId, commandId, { ...INTERNAL_ERROR });
    }

    const existing = this.inFlight.get(commandId);
    if (existing !== undefined && existing.fingerprint !== fingerprint) {
      return errorResult(requestId, commandId, conflictError());
    }

    let entry = existing;
    if (entry === undefined) {
      const created: InFlightEntry = { fingerprint, promise: this.runOnce(parsed, fingerprint) };
      entry = created;
      this.inFlight.set(commandId, created);
      const release = (): void => {
        if (this.inFlight.get(commandId) === created) this.inFlight.delete(commandId);
      };
      created.promise.then(release, release);
    }

    return toRpcResult(requestId, commandId, await entry.promise);
  }

  /** Store lookup, single execution and persistence for one commandId. */
  private async runOnce(parsed: ParsedRequest, fingerprint: string): Promise<Outcome> {
    let cached: StoredCommandResult | undefined;
    try {
      cached = await this.store.get(parsed.commandId);
    } catch {
      return { ok: false, error: makeError('INTERNAL_ERROR', '命令结果存储不可用', true) };
    }

    if (cached !== undefined) {
      if (cached.fingerprint !== fingerprint) return { ok: false, error: conflictError() };
      return restoreOutcome(cached);
    }

    const outcome = await this.executeAction(parsed);

    if (outcome.ok) {
      // Store failure propagates on purpose: the command may already have been
      // applied and must not be reported as a clean failure a retry could fix.
      await this.store.put(parsed.commandId, {
        action: parsed.action,
        fingerprint,
        ok: true,
        result: outcome.result,
        updatedAt: this.clock(),
      });
    }

    return outcome;
  }

  private async executeAction(parsed: ParsedRequest): Promise<Outcome> {
    try {
      const result = await this.dispatch(parsed.action, new PayloadReader(parsed.payload));
      return { ok: true, result };
    } catch (error) {
      if (error instanceof PayloadError) {
        return { ok: false, error: makeError('VALIDATION', `请求参数无效：${error.message}`) };
      }
      if (isDshDriverError(error)) return { ok: false, error: error.toApiError() };
      return { ok: false, error: { ...INTERNAL_ERROR } };
    }
  }

  private async dispatch(action: AgentAction, reader: PayloadReader): Promise<unknown> {
    switch (action) {
      case 'snapshot': {
        const at = this.clock();
        const [health, workspaces, sessions] = await Promise.all([
          this.driver.health(),
          this.driver.listWorkspaces(),
          this.driver.listSessions(),
        ]);
        const computer = { status: 'online', lastSeenAt: at, lastSyncedAt: at, dsh: health };
        return { computer, workspaces, sessions };
      }
      case 'read_session':
        return this.driver.readSession(reader.requiredString('sessionId'));
      case 'send_message': {
        const sessionId = reader.requiredString('sessionId');
        const clientMessageId = reader.requiredString('clientMessageId');
        const text = reader.requiredString('text');
        const mode = reader.requiredMode('mode');
        const expectedRunId = reader.optionalString('expectedRunId');
        const expectedSequence = reader.requiredNumber('expectedSequence');
        return this.driver.sendMessage(sessionId, {
          clientMessageId,
          text,
          mode,
          ...(expectedRunId === undefined ? {} : { expectedRunId }),
          expectedSequence,
        });
      }
      case 'create_workspace':
        return this.driver.createWorkspace(
          reader.requiredString('path'),
          reader.requiredString('title'),
        );
      case 'create_session': {
        const workspaceId = reader.requiredString('workspaceId');
        const prompt = reader.requiredString('prompt');
        const title = reader.optionalString('title');
        return title === undefined
          ? this.driver.createSession(workspaceId, prompt)
          : this.driver.createSession(workspaceId, prompt, title);
      }
      case 'cancel_run':
        return this.driver.cancelRun(
          reader.requiredString('runId'),
          reader.requiredString('expectedSessionId'),
        );
      case 'answer_questions':
        return this.driver.answerQuestions(
          reader.requiredString('runId'),
          reader.requiredString('sessionId'),
          reader.requiredNumber('questionVersion'),
          reader.requiredAnswers('answers'),
        );
      case 'rename_session':
        return this.driver.renameSession(
          reader.requiredString('sessionId'),
          reader.requiredString('title'),
        );
      default:
        // Exhaustiveness guard: an unknown action never reaches the driver.
        throw new PayloadError('未知动作');
    }
  }
}
