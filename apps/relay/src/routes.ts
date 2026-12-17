import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertSameOrigin, resolveAuth, requireWriteAuth } from './auth.js';
import { RelayError, invalidRequest, rateLimited, unauthenticated } from './errors.js';
import type { RateLimitRule } from './rate-limit.js';
import {
  clearSessionCookie,
  serializeSessionCookie,
  timingSafeEqualString,
} from './security.js';

const enrollSchema = z.object({
  name: z.string().trim().min(1).max(100),
  agentVersion: z.string().trim().min(1).max(64),
  dshVersion: z.string().trim().max(64).default(''),
  capabilities: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
});

const redeemSchema = z.object({
  code: z.string().trim().min(1).max(64),
  deviceName: z.string().trim().min(1).max(100),
});

const nativePairSchema = z
  .object({
    code: z.string().min(8).max(8).regex(/^[0-9]{8}$/),
    deviceName: z.string().trim().min(1).max(100),
    platform: z.literal('ios'),
    appVersion: z.string().trim().min(1).max(64).optional(),
    installationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const deviceParamsSchema = z.object({
  id: z.string().min(1).max(128),
});

const refreshSchema = z
  .object({
    refreshToken: z.string().min(16).max(512),
  })
  .strict();

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function parseBody<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body);
  if (!result.success) throw invalidRequest();
  return result.data;
}

/**
 * Identity HTTP surface. All browser writes require a same-origin Origin header;
 * session-authenticated writes additionally require the session Cookie and the
 * CSRF token issued at pairing redemption.
 */
export function registerIdentityRoutes(app: FastifyInstance): void {
  const { config, identities, runtime, rateLimiter, rateLimits } = app.services;

  /**
   * Bounded per-address fixed-window limit for credential-bearing endpoints.
   * Only the client address and scope are stored in the limiter; codes, tokens
   * and bodies never reach it. When limited we send 429 with Retry-After and a
   * stable RATE_LIMITED envelope so clients can back off.
   */
  const enforceLimit = (
    request: FastifyRequest,
    reply: { header(name: string, value: string): unknown },
    scope: keyof typeof rateLimits,
    rule: RateLimitRule,
  ): void => {
    if (!config.rateLimitEnabled) return;
    const key = `${scope}:${request.ip}`;
    const decision = rateLimiter.consume(key, rule);
    if (decision.allowed) return;
    reply.header('retry-after', String(decision.retryAfterSeconds));
    throw rateLimited(decision.retryAfterSeconds);
  };

  app.get('/healthz', async (_request, reply) => {
    return reply.send({ ok: true, status: 'ok' });
  });

  app.post('/api/agents/enroll', async (request, reply) => {
    enforceLimit(request, reply, 'enroll', rateLimits.enroll);
    const enrollToken = config.enrollToken;
    if (enrollToken === undefined) {
      throw new RelayError(403, 'ENROLL_DISABLED', '登记功能未开启');
    }
    const provided = headerValue(request, 'x-enroll-token');
    if (provided === undefined || !timingSafeEqualString(provided, enrollToken)) {
      throw new RelayError(401, 'INVALID_ENROLL_TOKEN', '登记口令无效');
    }
    const body = parseBody(enrollSchema, request.body);
    const result = identities.enroll(body);
    return reply.send(result);
  });

  app.post('/api/agent/pairing-codes', async (request, reply) => {
    enforceLimit(request, reply, 'pairingCode', rateLimits.pairingCode);
    const authorization = headerValue(request, 'authorization');
    const match = authorization === undefined ? null : /^Bearer\s+(.+)$/i.exec(authorization);
    const secret = match?.[1]?.trim() ?? '';
    if (secret.length === 0) throw unauthenticated('电脑凭据无效');
    const result = identities.createPairingCode(secret);
    return reply.send(result);
  });

  app.post('/api/pairing/redeem', async (request, reply) => {
    enforceLimit(request, reply, 'redeem', rateLimits.redeem);
    assertSameOrigin(request, config.publicOrigin);
    const body = parseBody(redeemSchema, request.body);
    const result = identities.redeemPairing(body.code, body.deviceName);
    reply.header(
      'set-cookie',
      serializeSessionCookie(result.sessionToken, {
        secure: config.cookieSecure,
        maxAgeSeconds: config.sessionTtlSeconds,
      }),
    );
    return reply.send(result.response);
  });

  app.post('/api/app/pair', async (request, reply) => {
    enforceLimit(request, reply, 'nativePair', rateLimits.nativePair);
    // Native pairing is a cross-origin-free JSON exchange authenticated by the
    // pairing code alone; no Origin, CSRF, Cookie or pre-existing session.
    const body = parseBody(nativePairSchema, request.body);
    const result = identities.redeemNativePairing(body.code, {
      deviceName: body.deviceName,
      ...(body.appVersion !== undefined ? { appVersion: body.appVersion } : {}),
      ...(body.installationId !== undefined ? { installationId: body.installationId } : {}),
    });
    reply.header('cache-control', 'no-store');
    return reply.send(result.response);
  });

  app.post('/api/app/refresh', async (request, reply) => {
    enforceLimit(request, reply, 'refresh', rateLimits.refresh);
    // Refresh is authenticated by the single-use refresh token alone (Bearer
    // semantics, no cookie/CSRF). Access + refresh tokens both rotate; the old
    // access token stops working immediately because its hash is replaced.
    const body = parseBody(refreshSchema, request.body);
    const result = identities.refreshNativeSession(body.refreshToken);
    reply.header('cache-control', 'no-store');
    return reply.send(result);
  });

  app.get('/api/me', async (request, reply) => {
    const { principal } = resolveAuth(request, identities);
    return reply.send({
      computer: principal.computer,
      device: principal.device,
      capabilities: principal.capabilities,
      unsupportedCapabilities: principal.unsupportedCapabilities,
      csrfToken: principal.csrfToken,
    });
  });

  app.get('/api/devices', async (request, reply) => {
    const { principal } = resolveAuth(request, identities);
    return reply.send({ devices: identities.listDevices(principal) });
  });

  app.delete('/api/devices/:id', async (request, reply) => {
    const auth = requireWriteAuth(request, identities, config.publicOrigin);
    const { principal } = auth;
    const params = deviceParamsSchema.safeParse(request.params);
    if (!params.success) throw invalidRequest();
    const { revokedCurrent } = identities.revokeDevice(principal, params.data.id);
    runtime.disconnectDevice(params.data.id);
    if (revokedCurrent && auth.mode === 'cookie') {
      reply.header('set-cookie', clearSessionCookie(config.cookieSecure));
    }
    return reply.send({ ok: true });
  });
}
