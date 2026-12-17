import type { FastifyRequest } from 'fastify';
import { forbiddenOrigin, invalidCsrf, unauthenticated } from './errors.js';
import type { IdentityRepository, Principal } from './repositories.js';
import { SESSION_COOKIE_NAME, parseCookies } from './security.js';

/** How the current request proved its identity. */
export type AuthMode = 'cookie' | 'bearer';

export interface AuthContext {
  readonly principal: Principal;
  readonly mode: AuthMode;
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

/**
 * Resolve the request principal.
 *
 * Precedence is deliberate: when a session Cookie is present the request is
 * treated as a browser request and authenticated ONLY through that Cookie, so a
 * Bearer header can never loosen the Cookie protections. Only when there is no
 * session Cookie is an explicit `Authorization: Bearer <token>` header used.
 */
export function resolveAuth(
  request: FastifyRequest,
  identities: IdentityRepository,
): AuthContext {
  const cookies = parseCookies(request.headers.cookie);
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  if (sessionToken !== undefined) {
    return { principal: identities.authenticate(sessionToken), mode: 'cookie' };
  }

  const authorization = headerValue(request, 'authorization');
  if (authorization !== undefined) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    const token = match?.[1];
    if (token !== undefined && token.length > 0) {
      return { principal: identities.authenticate(token), mode: 'bearer' };
    }
  }
  throw unauthenticated();
}

export function assertSameOrigin(request: FastifyRequest, expectedOrigin: string): void {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin !== expectedOrigin) {
    throw forbiddenOrigin();
  }
}

export function assertCsrf(
  request: FastifyRequest,
  identities: IdentityRepository,
  principal: Principal,
): void {
  const token = headerValue(request, 'x-csrf-token');
  if (typeof token !== 'string' || !identities.verifyCsrf(principal, token)) {
    throw invalidCsrf();
  }
}

/**
 * Resolve a principal for a state-changing route. Browser (Cookie) requests
 * still require the exact public Origin and the CSRF token; native Bearer
 * requests are explicit headers and need neither.
 */
export function requireWriteAuth(
  request: FastifyRequest,
  identities: IdentityRepository,
  expectedOrigin: string,
): AuthContext {
  const auth = resolveAuth(request, identities);
  if (auth.mode === 'cookie') {
    assertSameOrigin(request, expectedOrigin);
    assertCsrf(request, identities, auth.principal);
  }
  return auth;
}
