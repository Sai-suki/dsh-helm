import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  MESSAGE_MODES,
  validateMessageText,
  validateQuestionAnswers,
  validateTitle,
  type Command,
  type QuestionAnswer,
  type RealtimeTicketResponse,
} from '@helm/shared';
import type { RelayDatabase } from './db.js';
import { requireWriteAuth, resolveAuth } from './auth.js';
import { RelayError, invalidRequest } from './errors.js';
import type { Principal } from './repositories.js';
import type { Runtime, SessionDetailView } from './runtime.js';
import { randomId, sha256Hex } from './security.js';
import { canonicalJson, nowIso } from './time.js';

const MAX_ID_LENGTH = 128;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_ANSWER_COUNT = 100;
const MAX_OPTION_COUNT = 100;

const idSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .refine((value) => value.trim().length > 0, 'ID 不能为空白');

const codePointString = (maxLength: number) =>
  z
    .string()
    .refine((value) => value.trim().length > 0, '文本不能为空白')
    .refine((value) => [...value].length <= maxLength, `文本不能超过 ${maxLength} 个字符`);

const syncSchema = z.object({}).strict();

const createSessionSchema = z
  .object({
    workspaceId: idSchema,
    title: codePointString(MAX_TITLE_LENGTH).optional(),
    prompt: codePointString(MAX_MESSAGE_TEXT_LENGTH),
  })
  .strict();

const createWorkspaceSchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    title: codePointString(MAX_TITLE_LENGTH),
  })
  .strict();

const sendMessageSchema = z
  .object({
    clientMessageId: idSchema,
    text: codePointString(MAX_MESSAGE_TEXT_LENGTH),
    mode: z.enum(['followup', 'steer']),
    expectedRunId: idSchema.optional(),
    expectedSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const cancelRunSchema = z
  .object({
    sessionId: idSchema,
    expectedRunId: idSchema,
  })
  .strict();

const questionAnswerSchema = z
  .object({
    questionId: idSchema,
    optionIds: z.array(idSchema).max(MAX_OPTION_COUNT).optional(),
    text: codePointString(MAX_MESSAGE_TEXT_LENGTH).optional(),
    skip: z.literal(true).optional(),
  })
  .strict();

const answerQuestionsSchema = z
  .object({
    sessionId: idSchema,
    questionVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    answers: z.array(questionAnswerSchema).min(1).max(MAX_ANSWER_COUNT),
  })
  .strict();

const renameSessionSchema = z
  .object({
    title: codePointString(MAX_TITLE_LENGTH),
  })
  .strict();

const sessionParamsSchema = z.object({ id: idSchema });
const commandParamsSchema = z.object({ id: idSchema });
const sessionListQuerySchema = z.object({
  query: z.string().max(512).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const eventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_IDEMPOTENCY_KEY_LENGTH);

interface IdempotencyRow {
  id: string;
  computer_id: string;
  device_id: string;
  idempotency_key: string;
  method: string;
  path: string;
  request_hash: string;
  command_id: string | null;
  response_json: string | null;
  created_at: string;
}

interface BeginCommandSpec {
  action: Command['action'];
  targetId?: string;
  sessionId?: string;
  clientMessageId: string;
  payload: unknown;
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function parseWithSchema<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw invalidRequest();
  return result.data;
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const raw = headerValue(request, 'idempotency-key');
  if (raw === undefined) {
    throw new RelayError(400, 'INVALID_REQUEST', '缺少 Idempotency-Key 请求头');
  }
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new RelayError(400, 'INVALID_REQUEST', 'Idempotency-Key 长度无效');
  }
  return parsed.data;
}

function assertMessageText(value: string): void {
  const result = validateMessageText(value);
  if (!result.ok) {
    throw new RelayError(400, result.code, result.message);
  }
}

function assertTitle(value: string): void {
  const result = validateTitle(value);
  if (!result.ok) {
    throw new RelayError(400, result.code, result.message);
  }
}

function stateConflict(code: string, message: string, detail: unknown): RelayError {
  return new RelayError(409, code, message, false, { latest: detail });
}

function assertSessionSequence(detail: SessionDetailView, expectedSequence: number): void {
  if (detail.sequence !== expectedSequence) {
    throw stateConflict('SESSION_CHANGED', '会话状态已变化，请刷新后重试', detail);
  }
}

function assertExpectedRun(detail: SessionDetailView, expectedRunId: string | undefined): void {
  if (expectedRunId === undefined) return;
  if (detail.activeRun?.id !== expectedRunId) {
    throw stateConflict('SESSION_CHANGED', '当前运行已变化，请刷新后重试', detail);
  }
}

function toQuestionAnswers(
  answers: readonly z.infer<typeof questionAnswerSchema>[],
): QuestionAnswer[] {
  return answers.map((answer) => ({
    questionId: answer.questionId,
    ...(answer.optionIds !== undefined ? { optionIds: answer.optionIds } : {}),
    ...(answer.text !== undefined ? { text: answer.text } : {}),
    ...(answer.skip !== undefined ? { skip: answer.skip } : {}),
  }));
}

function assertQuestionVersion(
  detail: SessionDetailView,
  questionVersion: number,
  answers: readonly z.infer<typeof questionAnswerSchema>[],
): void {
  const questions = detail.pendingQuestions ?? [];
  const currentVersion = questions[0]?.version;
  if (currentVersion === undefined || currentVersion !== questionVersion) {
    throw stateConflict('QUESTIONS_CHANGED', '待回答问题已变化，请刷新后重试', detail);
  }
  const validation = validateQuestionAnswers(questions, toQuestionAnswers(answers));
  if (!validation.ok) {
    throw new RelayError(
      400,
      validation.code,
      validation.message,
      false,
      validation.questionId.length > 0 ? { questionId: validation.questionId } : undefined,
    );
  }
}

function requestPath(request: FastifyRequest): string {
  const url = request.url;
  const queryIndex = url.indexOf('?');
  return queryIndex < 0 ? url : url.slice(0, queryIndex);
}

function requestHash(method: string, path: string, body: unknown): string {
  return sha256Hex(canonicalJson({ method, path, body: body ?? {} }));
}

function parseStoredCommand(json: string | null): Command | undefined {
  if (json === null || json.length === 0) return undefined;
  try {
    const value = JSON.parse(json) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.action !== 'string') return undefined;
    return value as Command;
  } catch {
    return undefined;
  }
}

function existingCommand(
  runtime: Runtime,
  computerId: string,
  row: IdempotencyRow,
): Command {
  if (row.command_id !== null) {
    try {
      return runtime.readCommand(computerId, row.command_id);
    } catch {
      const fallback = parseStoredCommand(row.response_json);
      if (fallback !== undefined) return fallback;
      throw new RelayError(409, 'IDEMPOTENCY_CONFLICT', '幂等记录对应的指令已不可用');
    }
  }
  const fallback = parseStoredCommand(row.response_json);
  if (fallback !== undefined) return fallback;
  throw new RelayError(500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试', true);
}

interface EnqueueDeps {
  readonly db: RelayDatabase;
  readonly runtime: Runtime;
  readonly principal: Principal;
  readonly request: FastifyRequest;
  readonly idempotencyKey: string;
  readonly spec: BeginCommandSpec;
}

function enqueueIdempotently(deps: EnqueueDeps): Command {
  const { db, runtime, principal, request, idempotencyKey, spec } = deps;
  const computerId = principal.computer.id;
  const deviceId = principal.device.id;
  const method = request.method.toUpperCase();
  const path = requestPath(request);
  const hash = requestHash(method, path, request.body);

  return db.transaction(() => {
    const existing = db.get<IdempotencyRow>(
      `SELECT * FROM idempotency_records
        WHERE device_id = ? AND idempotency_key = ?`,
      deviceId,
      idempotencyKey,
    );
    if (existing !== undefined) {
      if (
        existing.method !== method ||
        existing.path !== path ||
        existing.request_hash !== hash
      ) {
        throw new RelayError(409, 'IDEMPOTENCY_CONFLICT', '同一幂等键不能用于不同请求');
      }
      return existingCommand(runtime, computerId, existing);
    }

    const recordId = randomId('idem');
    const timestamp = nowIso();
    db.run(
      `INSERT INTO idempotency_records (
         id, computer_id, device_id, idempotency_key, method, path,
         request_hash, command_id, response_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      recordId,
      computerId,
      deviceId,
      idempotencyKey,
      method,
      path,
      hash,
      timestamp,
    );

    const command = runtime.beginCommand({
      computerId,
      deviceId,
      action: spec.action,
      ...(spec.targetId !== undefined ? { targetId: spec.targetId } : {}),
      ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
      clientMessageId: spec.clientMessageId,
      payload: spec.payload,
      initialState: 'queued',
    });

    db.run(
      'UPDATE idempotency_records SET command_id = ?, response_json = ? WHERE id = ?',
      command.id,
      canonicalJson(command),
      recordId,
    );
    return command;
  });
}

export function registerBusinessRoutes(app: FastifyInstance): void {
  const { config, db, identities, runtime } = app.services;

  const requireReadablePrincipal = (request: FastifyRequest): Principal =>
    resolveAuth(request, identities).principal;

  // Cookie requests keep the Origin + CSRF requirements; only an explicit
  // Bearer request (with no session Cookie) is accepted without them.
  const requireWritablePrincipal = (request: FastifyRequest): Principal =>
    requireWriteAuth(request, identities, config.publicOrigin).principal;

  const requireOnline = (principal: Principal): void => {
    if (!runtime.isOnline(principal.computer.id)) {
      throw new RelayError(409, 'COMPUTER_OFFLINE', '电脑当前离线，请稍后再试', true);
    }
  };

  app.post('/api/realtime/ticket', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const ticket: RealtimeTicketResponse = runtime.issueTicket(principal);
    return reply.code(200).send(ticket);
  });

  app.get('/api/computer', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    return reply.send(runtime.readComputer(principal.computer.id));
  });

  app.get('/api/workspaces', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    return reply.send(runtime.readWorkspaces(principal.computer.id));
  });

  app.post('/api/workspaces', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const body = parseWithSchema(createWorkspaceSchema, request.body);
    assertTitle(body.title);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'create_workspace',
        clientMessageId: idempotencyKey,
        payload: {
          path: body.path,
          title: body.title,
        },
      },
    });
    return reply.code(202).send(command);
  });

  app.get('/api/sessions', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    const query = parseWithSchema(sessionListQuerySchema, request.query ?? {});
    return reply.send(
      runtime.readSessions(principal.computer.id, {
        ...(query.query !== undefined ? { query: query.query } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      }),
    );
  });

  app.get('/api/sessions/:id', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    const params = parseWithSchema(sessionParamsSchema, request.params);
    return reply.send(runtime.readSession(principal.computer.id, params.id));
  });

  app.get('/api/commands/:id', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    const params = parseWithSchema(commandParamsSchema, request.params);
    return reply.send(runtime.readCommand(principal.computer.id, params.id));
  });

  app.get('/api/events', async (request, reply) => {
    const principal = requireReadablePrincipal(request);
    const query = parseWithSchema(eventsQuerySchema, request.query ?? {});
    return reply.send(runtime.readEvents(principal.computer.id, query.after));
  });

  app.post('/api/sync', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    parseWithSchema(syncSchema, request.body ?? {});
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'snapshot',
        clientMessageId: idempotencyKey,
        payload: {},
      },
    });
    return reply.code(202).send(command);
  });

  app.post('/api/sessions', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const body = parseWithSchema(createSessionSchema, request.body);
    assertMessageText(body.prompt);
    if (body.title !== undefined) assertTitle(body.title);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'create_session',
        ...(body.workspaceId !== undefined ? { targetId: body.workspaceId } : {}),
        clientMessageId: idempotencyKey,
        payload: {
          workspaceId: body.workspaceId,
          prompt: body.prompt,
          ...(body.title !== undefined ? { title: body.title } : {}),
        },
      },
    });
    return reply.code(202).send(command);
  });

  app.post('/api/sessions/:id/messages', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const params = parseWithSchema(sessionParamsSchema, request.params);
    const body = parseWithSchema(sendMessageSchema, request.body);
    assertMessageText(body.text);
    if (!(MESSAGE_MODES as readonly string[]).includes(body.mode)) throw invalidRequest();
    const detail = runtime.readSession(principal.computer.id, params.id);
    assertSessionSequence(detail, body.expectedSequence);
    assertExpectedRun(detail, body.expectedRunId);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'send_message',
        sessionId: params.id,
        clientMessageId: body.clientMessageId,
        payload: {
          sessionId: params.id,
          clientMessageId: body.clientMessageId,
          text: body.text,
          mode: body.mode,
          ...(body.expectedRunId !== undefined ? { expectedRunId: body.expectedRunId } : {}),
          expectedSequence: body.expectedSequence,
        },
      },
    });
    return reply.code(202).send(command);
  });

  app.post('/api/runs/:id/cancel', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const params = parseWithSchema(sessionParamsSchema, request.params);
    const body = parseWithSchema(cancelRunSchema, request.body);
    if (body.expectedRunId !== params.id) throw invalidRequest();
    const detail = runtime.readSession(principal.computer.id, body.sessionId);
    assertExpectedRun(detail, body.expectedRunId);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'cancel_run',
        targetId: params.id,
        sessionId: body.sessionId,
        clientMessageId: idempotencyKey,
        payload: {
          runId: params.id,
          expectedSessionId: body.sessionId,
        },
      },
    });
    return reply.code(202).send(command);
  });

  app.post('/api/runs/:id/answers', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const params = parseWithSchema(sessionParamsSchema, request.params);
    const body = parseWithSchema(answerQuestionsSchema, request.body);
    const detail = runtime.readSession(principal.computer.id, body.sessionId);
    assertQuestionVersion(detail, body.questionVersion, body.answers);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'answer_questions',
        targetId: params.id,
        sessionId: body.sessionId,
        clientMessageId: idempotencyKey,
        payload: {
          runId: params.id,
          sessionId: body.sessionId,
          questionVersion: body.questionVersion,
          answers: body.answers,
        },
      },
    });
    return reply.code(202).send(command);
  });

  app.post('/api/sessions/:id/rename', async (request, reply) => {
    const principal = requireWritablePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request);
    requireOnline(principal);
    const params = parseWithSchema(sessionParamsSchema, request.params);
    const body = parseWithSchema(renameSessionSchema, request.body);
    assertTitle(body.title);
    runtime.readSession(principal.computer.id, params.id);
    const command = enqueueIdempotently({
      db,
      runtime,
      principal,
      request,
      idempotencyKey,
      spec: {
        action: 'rename_session',
        targetId: params.id,
        sessionId: params.id,
        clientMessageId: idempotencyKey,
        payload: {
          sessionId: params.id,
          title: body.title,
        },
      },
    });
    return reply.code(202).send(command);
  });
}

export type { Principal, QuestionAnswer };
