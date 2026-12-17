import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayApp, loadConfig } from '../dist/index.js';

export const ENROLL_TOKEN = 'test-enroll-token-7f3c9a';
export const ORIGIN = 'http://localhost:8787';

export function makeApp({ env = {}, now, defaultLogger = false, rateLimits, rateLimiter } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-relay-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '8787',
    DATABASE_PATH: join(dir, 'relay.sqlite'),
    ENROLL_TOKEN,
    PUBLIC_ORIGIN: ORIGIN,
    SESSION_TTL_DAYS: '30',
    LOG_LEVEL: 'silent',
    ...env,
  });
  const app = createRelayApp({
    config,
    ...(now !== undefined ? { now } : {}),
    ...(defaultLogger ? {} : { logger: false }),
    ...(rateLimits !== undefined ? { rateLimits } : {}),
    ...(rateLimiter !== undefined ? { rateLimiter } : {}),
  });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { app, config, dir, cleanup };
}

export async function setupApp(t, options = {}) {
  const { app, config, dir, cleanup } = makeApp(options);
  t.after(async () => {
    await app.close().catch(() => undefined);
    cleanup();
  });
  return { app, config, dir };
}

export async function enrollComputer(app, overrides = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/agents/enroll',
    headers: { 'x-enroll-token': ENROLL_TOKEN },
    payload: {
      name: 'MacBook Pro',
      agentVersion: '0.1.0',
      dshVersion: '1.2.3',
      capabilities: ['sessions.read', 'commands.write'],
      ...overrides,
    },
  });
}

export async function createPairing(app, agentSecret) {
  return app.inject({
    method: 'POST',
    url: '/api/agent/pairing-codes',
    headers: { authorization: `Bearer ${agentSecret}` },
  });
}

export async function redeem(app, code, { deviceName = 'iPhone', origin = ORIGIN } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/pairing/redeem',
    headers: origin === null ? {} : { origin },
    payload: { code, deviceName },
  });
}

export function parseSetCookie(res) {
  const raw = res.headers['set-cookie'];
  if (!raw) throw new Error('响应缺少 Set-Cookie');
  const value = Array.isArray(raw) ? raw[0] : raw;
  const [pair, ...attrs] = value.split(';').map((part) => part.trim());
  const index = pair.indexOf('=');
  return {
    raw: value,
    name: pair.slice(0, index),
    value: pair.slice(index + 1),
    attrs,
  };
}
