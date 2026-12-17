import type { RelayConfig } from './config.js';
import type { RelayDatabase } from './db.js';
import type { IdentityRepository } from './repositories.js';
import type { RateLimiter, RateLimitRule } from './rate-limit.js';
import type { Runtime } from './runtime.js';

/** Shared service container exposed on the Fastify instance for later packages. */
/** Per-scope limits for credential-bearing endpoints (bounded per client address). */
export interface RelayRateLimits {
  readonly enroll: RateLimitRule;
  readonly pairingCode: RateLimitRule;
  readonly redeem: RateLimitRule;
  readonly nativePair: RateLimitRule;
  readonly refresh: RateLimitRule;
}

export const DEFAULT_RATE_LIMITS: RelayRateLimits = {
  enroll: { limit: 30, windowMs: 10 * 60 * 1000 },
  pairingCode: { limit: 60, windowMs: 60 * 1000 },
  redeem: { limit: 100, windowMs: 60 * 1000 },
  nativePair: { limit: 100, windowMs: 60 * 1000 },
  refresh: { limit: 120, windowMs: 60 * 1000 },
};

export interface RelayAppServices {
  readonly config: RelayConfig;
  readonly db: RelayDatabase;
  readonly identities: IdentityRepository;
  readonly runtime: Runtime;
  readonly rateLimiter: RateLimiter;
  readonly rateLimits: RelayRateLimits;
}

declare module 'fastify' {
  interface FastifyInstance {
    services: RelayAppServices;
    /** Close the SQLite handle owned by this app. Safe to call more than once. */
    closeDatabase: () => void;
  }
}
