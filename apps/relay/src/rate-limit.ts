/**
 * Bounded in-memory fixed-window rate limiter for credential-bearing endpoints.
 *
 * - Memory is bounded: once `maxKeys` is reached, expired buckets are swept and
 *   the oldest bucket is evicted, so an attacker cannot grow memory without
 *   bound by cycling keys.
 * - The clock is injectable so tests can advance time deterministically.
 * - Keys are opaque strings built from the client address and a scope; the
 *   limiter never stores request bodies, tokens or pairing codes.
 */

export interface RateLimitRule {
  /** Maximum number of requests allowed per window. */
  readonly limit: number;
  /** Window length in milliseconds. */
  readonly windowMs: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Seconds until the current window resets (>= 1 when limited). */
  readonly retryAfterSeconds: number;
  readonly remaining: number;
}

interface Bucket {
  count: number;
  resetAtMs: number;
}

export interface RateLimiterOptions {
  readonly now?: () => number;
  readonly maxKeys?: number;
}

const DEFAULT_MAX_KEYS = 10_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(options: RateLimiterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  }

  /**
   * Consume one unit for `key` under `rule`. Returns whether the request is
   * allowed. Denied requests do not extend the window.
   */
  consume(key: string, rule: RateLimitRule): RateLimitDecision {
    const nowMs = this.now();
    const existing = this.buckets.get(key);
    if (existing === undefined || existing.resetAtMs <= nowMs) {
      this.sweepExpired(nowMs);
      this.makeRoom(nowMs);
      const resetAtMs = nowMs + rule.windowMs;
      const count = 1;
      this.buckets.set(key, { count, resetAtMs });
      return {
        allowed: count <= rule.limit,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        remaining: Math.max(0, rule.limit - count),
      };
    }

    if (existing.count >= rule.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
        remaining: 0,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
      remaining: Math.max(0, rule.limit - existing.count),
    };
  }

  /** Number of live buckets; exposed for bounded-memory tests. */
  size(): number {
    return this.buckets.size;
  }

  reset(): void {
    this.buckets.clear();
  }

  private sweepExpired(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAtMs <= nowMs) this.buckets.delete(key);
    }
  }

  private makeRoom(nowMs: number): void {
    if (this.buckets.size < this.maxKeys) return;
    this.sweepExpired(nowMs);
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done === true) break;
      this.buckets.delete(oldest.value);
    }
  }
}
