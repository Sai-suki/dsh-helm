import Fastify, { type FastifyInstance } from 'fastify';
import type { ApiError } from '@helm/shared';
import { registerBusinessRoutes } from './business-routes.js';
import { fastifyLoggerConfig, type RelayConfig } from './config.js';
import { openRelayDatabase, type RelayDatabase } from './db.js';
import { RelayError, errorEnvelope } from './errors.js';
import { IdentityRepository } from './repositories.js';
import { RateLimiter } from './rate-limit.js';
import { registerIdentityRoutes } from './routes.js';
import { Runtime } from './runtime.js';
import { DEFAULT_RATE_LIMITS, type RelayRateLimits } from './services.js';

export interface RelayAppOptions {
  readonly config: RelayConfig;
  readonly db?: RelayDatabase;
  readonly now?: () => Date;
  readonly migrationsDir?: string;
  readonly logger?: boolean;
  /** Override per-scope rate limits (tests use tiny limits). */
  readonly rateLimits?: Partial<RelayRateLimits>;
  readonly rateLimiter?: RateLimiter;
}

function getClientStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) return statusCode;
  return undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

function registerDeferredRoutes(app: FastifyInstance): void {
  registerBusinessRoutes(app);
}

export function createRelayApp(options: RelayAppOptions): FastifyInstance {
  const { config } = options;
  const app = Fastify({
    logger: options.logger === false ? false : fastifyLoggerConfig(config),
    bodyLimit: 64 * 1024,
  });

  const db = options.db ?? openRelayDatabase(config.databasePath, options.migrationsDir);
  const identities = new IdentityRepository(db, config, options.now);
  const runtime = new Runtime({
    app,
    config,
    db,
    identities,
    ...(options.now !== undefined ? { options: { now: options.now } } : {}),
  });

  const rateLimiter = options.rateLimiter ?? new RateLimiter();
  const rateLimits: RelayRateLimits = { ...DEFAULT_RATE_LIMITS, ...options.rateLimits };
  app.decorate('services', { config, db, identities, runtime, rateLimiter, rateLimits });
  app.decorate('closeDatabase', () => {
    db.close();
  });
  app.addHook('onReady', async () => {
    runtime.start();
  });
  // Fastify waits for active HTTP/WebSocket connections before running onClose.
  // Terminate realtime sockets first so app.close() cannot deadlock.
  app.addHook('preClose', async () => {
    await runtime.stop();
  });
  app.addHook('onClose', async () => {
    await runtime.stop();
    db.close();
  });

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply
      .code(404)
      .header('cache-control', 'no-store')
      .send(errorEnvelope({ code: 'NOT_FOUND', message: '资源不存在', retryable: false }));
  });

  app.setErrorHandler((error, request, reply) => {
    let statusCode = 500;
    let apiError: ApiError = {
      code: 'INTERNAL_ERROR',
      message: '服务暂时不可用，请稍后重试',
      retryable: false,
    };

    if (error instanceof RelayError) {
      statusCode = error.statusCode;
      apiError = error.toApiError();
    } else {
      const clientStatus = getClientStatusCode(error);
      if (clientStatus !== undefined) {
        statusCode = clientStatus;
        apiError = {
          code: clientStatus === 404 ? 'NOT_FOUND' : 'INVALID_REQUEST',
          message: clientStatus === 404 ? '资源不存在' : '请求参数无效',
          retryable: false,
        };
      } else {
        // Log only the error class so bodies, tokens, codes and stack do not leak.
        request.log.error({ err: { name: errorName(error) } }, 'request failed');
      }
    }

    return reply
      .code(statusCode)
      .header('cache-control', 'no-store')
      .send(errorEnvelope(apiError));
  });

  registerIdentityRoutes(app);
  registerDeferredRoutes(app);

  return app;
}
