import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
};

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  DATABASE_PATH: z.string().min(1).default('data/relay.sqlite'),
  ENROLL_TOKEN: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  /** Master switch for credential-endpoint rate limits (default on). */
  RATE_LIMIT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

export interface RelayConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly enrollToken?: string;
  readonly publicOrigin: string;
  readonly sessionTtlSeconds: number;
  readonly cookieSecure: boolean;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly rateLimitEnabled: boolean;
}

function normalizeOrigin(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('PUBLIC_ORIGIN 必须使用 http 或 https 协议');
  }
  return parsed.origin;
}

/**
 * Validate process environment. Every field has a safe default except secrets,
 * which are optional and never logged.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues
      .map((issue) => issue.path.join('.') || 'env')
      .filter((field, index, all) => all.indexOf(field) === index)
      .join(', ');
    // Do not include received values; they may be secrets.
    throw new Error(`环境变量配置无效: ${fields}`);
  }

  const data = parsed.data;
  const defaultOrigin = `http://localhost:${String(data.PORT)}`;
  const publicOrigin = normalizeOrigin(data.PUBLIC_ORIGIN ?? defaultOrigin);

  const config: RelayConfig = {
    nodeEnv: data.NODE_ENV,
    host: data.HOST,
    port: data.PORT,
    databasePath: data.DATABASE_PATH,
    publicOrigin,
    sessionTtlSeconds: data.SESSION_TTL_DAYS * 24 * 60 * 60,
    cookieSecure: data.NODE_ENV === 'production',
    logLevel: data.LOG_LEVEL,
    rateLimitEnabled: data.RATE_LIMIT_ENABLED,
    ...(data.ENROLL_TOKEN !== undefined ? { enrollToken: data.ENROLL_TOKEN } : {}),
  };
  return config;
}

/**
 * Fastify logger options with explicit redaction for credential-bearing headers
 * and response headers. Tests pass logger:false instead of relying on this.
 */
export function fastifyLoggerConfig(config: RelayConfig) {
  return {
    level: config.logLevel,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-enroll-token"]',
        'req.headers["x-csrf-token"]',
        'res.headers["set-cookie"]',
        '*.code',
        '*.token',
        '*.agentSecret',
        '*.csrfToken',
        '*.sessionToken',
        '*.accessToken',
        '*.refreshToken',
        '*.agentSecret',
        '*.refresh_token',
      ],
      censor: '[REDACTED]',
    },
  };
}
