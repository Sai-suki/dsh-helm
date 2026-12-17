import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const MAX_CREDENTIALS_BYTES = 64 * 1024;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SAFE_SECRET = /^[\x21-\x7e]{8,512}$/;
const DEFAULT_RELATIVE = ['.config', 'helm', 'agent.json'] as const;

export type CredentialsErrorCode =
  | 'CREDENTIALS_INVALID'
  | 'CREDENTIALS_PERMISSIONS'
  | 'CREDENTIALS_UNREADABLE'
  | 'CREDENTIALS_WRITE_FAILED';

/** Failure whose message is safe to print: never includes file contents or secrets. */
export class CredentialsError extends Error {
  readonly code: CredentialsErrorCode;

  constructor(code: CredentialsErrorCode, message: string) {
    super(message);
    this.name = 'CredentialsError';
    this.code = code;
  }
}

export interface AgentCredentials {
  version: 1;
  relayUrl: string;
  computerId: string;
  agentSecret: string;
  computerName?: string;
  createdAt?: string;
  updatedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Default credential path: `~/.config/helm/agent.json` (HOME-aware). */
export function resolveCredentialsPath(input?: string): string {
  const raw = input !== undefined && input.length > 0 ? input : undefined;
  if (raw === undefined) {
    return path.join(os.homedir(), ...DEFAULT_RELATIVE);
  }
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

/** Normalizes a relay URL to `http(s)://host[:port][base]` without trailing slash. */
export function normalizeRelayUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new CredentialsError('CREDENTIALS_INVALID', 'relay 地址无效：需要 http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CredentialsError('CREDENTIALS_INVALID', 'relay 地址无效：仅支持 http(s) URL');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CredentialsError('CREDENTIALS_INVALID', 'relay 地址无效：不能包含用户名或密码');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new CredentialsError('CREDENTIALS_INVALID', 'relay 地址无效：不能包含查询或片段');
  }
  const base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return base;
}

function parseCredentials(raw: string, filePath: string): AgentCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialsError(
      'CREDENTIALS_INVALID',
      `凭据文件损坏（不是合法 JSON）：${filePath}`,
    );
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    throw new CredentialsError(
      'CREDENTIALS_INVALID',
      `凭据文件结构不受支持：${filePath}`,
    );
  }
  const relayRaw = parsed.relayUrl;
  const computerId = parsed.computerId;
  const agentSecret = parsed.agentSecret;
  if (
    typeof relayRaw !== 'string' ||
    typeof computerId !== 'string' ||
    typeof agentSecret !== 'string' ||
    !SAFE_ID.test(computerId) ||
    !SAFE_SECRET.test(agentSecret)
  ) {
    throw new CredentialsError(
      'CREDENTIALS_INVALID',
      `凭据文件缺少必要字段或字段格式错误：${filePath}`,
    );
  }
  let relayUrl: string;
  try {
    relayUrl = normalizeRelayUrl(relayRaw);
  } catch {
    throw new CredentialsError(
      'CREDENTIALS_INVALID',
      `凭据文件中的 relay 地址无效：${filePath}`,
    );
  }
  const computerName =
    typeof parsed.computerName === 'string' && parsed.computerName.trim().length > 0
      ? parsed.computerName.trim()
      : undefined;
  const createdAt = typeof parsed.createdAt === 'string' ? parsed.createdAt : undefined;
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined;
  return {
    version: 1,
    relayUrl,
    computerId,
    agentSecret,
    ...(computerName === undefined ? {} : { computerName }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

export async function credentialsExist(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false;
    throw new CredentialsError(
      'CREDENTIALS_UNREADABLE',
      `无法读取凭据文件状态：${filePath}`,
    );
  }
}

/**
 * Reads credentials after enforcing a regular, owner-only (0600) file. Any
 * malformed or over-shared file is rejected without echoing its contents.
 */
export async function readCredentials(filePath: string): Promise<AgentCredentials> {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = await fs.lstat(resolved);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      throw new CredentialsError('CREDENTIALS_INVALID', `凭据文件不存在：${resolved}`);
    }
    throw new CredentialsError('CREDENTIALS_UNREADABLE', `无法读取凭据文件：${resolved}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CredentialsError(
      'CREDENTIALS_PERMISSIONS',
      `凭据路径必须是普通文件（不能是符号链接或目录）：${resolved}`,
    );
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new CredentialsError(
      'CREDENTIALS_PERMISSIONS',
      `凭据文件权限过宽，拒绝使用（请执行 chmod 600）：${resolved}`,
    );
  }
  if (stat.size > MAX_CREDENTIALS_BYTES) {
    throw new CredentialsError('CREDENTIALS_INVALID', `凭据文件过大：${resolved}`);
  }
  let raw: string;
  try {
    raw = await fs.readFile(resolved, 'utf8');
  } catch {
    throw new CredentialsError('CREDENTIALS_UNREADABLE', `无法读取凭据文件：${resolved}`);
  }
  return parseCredentials(raw, resolved);
}

/**
 * Atomically writes credentials with 0600 permissions (temp file in the same
 * directory, fsync, then rename) inside a 0700 directory.
 */
export async function writeCredentials(
  filePath: string,
  credentials: AgentCredentials,
): Promise<void> {
  const resolved = path.resolve(filePath);
  const directory = path.dirname(resolved);
  const baseName = path.basename(resolved);
  const payload = `${JSON.stringify(credentials, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_CREDENTIALS_BYTES) {
    throw new CredentialsError('CREDENTIALS_WRITE_FAILED', '凭据文件内容过大，拒绝写入');
  }
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(directory, 0o700).catch(() => undefined);
    }
    const suffix = `${process.pid}.${randomBytes(8).toString('hex')}`;
    const tempPath = path.join(directory, `.${baseName}.${suffix}.tmp`);
    let handle: fs.FileHandle | undefined;
    let renamed = false;
    try {
      handle = await fs.open(tempPath, 'wx', 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.close();
      handle = undefined;
      await fs.rename(tempPath, resolved);
      renamed = true;
    } finally {
      if (handle !== undefined) await handle.close().catch(() => undefined);
      if (!renamed) await fs.unlink(tempPath).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CredentialsError) throw error;
    throw new CredentialsError(
      'CREDENTIALS_WRITE_FAILED',
      `无法写入凭据文件：${resolved}`,
    );
  }
}
