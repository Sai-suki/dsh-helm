import type {
  Computer,
  ComputerStatus,
  CreatePairingCodeResponse,
  Device,
  DshStatus,
  EnrollResponse,
  NativePairResponse,
  NativeRefreshResponse,
  RedeemPairingResponse,
} from '@helm/shared';
import type { RelayConfig } from './config.js';
import type { RelayDatabase } from './db.js';
import { RelayError, pairingUnavailable, unauthenticated } from './errors.js';
import {
  PAIRING_CODE_TTL_SECONDS,
  generateAgentSecret,
  generateCsrfToken,
  generatePairingCode,
  randomId,
  randomToken,
  sha256Hex,
  timingSafeEqualHash,
} from './security.js';
import { addSecondsIso, nowIso } from './time.js';

export interface ComputerRow {
  id: string;
  name: string;
  agent_secret_hash: string;
  agent_version: string;
  dsh_version: string;
  capabilities_json: string;
  unsupported_capabilities_json: string;
  status: string;
  dsh_status: string;
  last_seen_at: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DeviceRow {
  id: string;
  computer_id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

interface SessionJoinRow extends ComputerRow {
  session_id: string;
  session_platform: string | null;
  device_id: string;
  session_token_hash: string;
  session_created_at: string;
  csrf_token_hash: string;
  csrf_token: string | null;
  session_expires_at: string;
  session_last_seen_at: string | null;
  session_revoked_at: string | null;
  device_name: string;
  device_created_at: string;
  device_last_seen_at: string | null;
  device_revoked_at: string | null;
}

export interface Principal {
  readonly computer: Computer;
  readonly device: Device;
  readonly capabilities: string[];
  readonly unsupportedCapabilities: string[];
  readonly csrfToken: string;
  readonly csrfTokenHash: string;
  readonly sessionId: string;
}

export interface EnrollInput {
  name: string;
  agentVersion: string;
  dshVersion: string;
  capabilities: string[];
}

export interface RedeemResult {
  readonly response: RedeemPairingResponse;
  readonly sessionToken: string;
}

export interface NativePairInput {
  readonly deviceName: string;
  readonly appVersion?: string;
  readonly installationId?: string;
}

export interface NativeRedeemResult {
  readonly response: NativePairResponse;
  readonly accessToken: string;
}

/** Native (SwiftUI) access tokens must stay valid for at least 30 days. */
const NATIVE_MIN_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Refresh tokens outlive their access token and rotate on every use. */
const NATIVE_REFRESH_TTL_SECONDS = 90 * 24 * 60 * 60;
/** A rotated token replayed within this window is treated as a concurrent retry. */
const REFRESH_REPLAY_GRACE_MS = 10_000;

/**
 * Identity persistence and security operations. All writes that can race use a
 * transaction plus a conditional UPDATE so idempotency never relies on a
 * read-then-write check alone.
 */
export class IdentityRepository {
  private readonly db: RelayDatabase;
  private readonly config: RelayConfig;
  private readonly now: () => Date;

  constructor(db: RelayDatabase, config: RelayConfig, now: () => Date = () => new Date()) {
    this.db = db;
    this.config = config;
    this.now = now;
  }

  enroll(input: EnrollInput): EnrollResponse {
    const timestamp = nowIso(this.now());
    const computerId = randomId('cmp');
    const agentSecret = generateAgentSecret();
    const secretHash = sha256Hex(agentSecret);
    const capabilities = [...new Set(input.capabilities)];
    const name = input.name.trim();

    this.db.run(
      `INSERT INTO computers (
         id, name, agent_secret_hash, agent_version, dsh_version,
         capabilities_json, status, dsh_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'offline', 'unavailable', ?, ?)`,
      computerId,
      name,
      secretHash,
      input.agentVersion.trim(),
      input.dshVersion.trim(),
      JSON.stringify(capabilities),
      timestamp,
      timestamp,
    );

    return { computerId, agentSecret };
  }

  /** Constant-time bearer verification bound to one computer id. */
  authenticateAgent(computerId: string, bearerSecret: string): Computer {
    const row = this.db.get<ComputerRow>(
      'SELECT * FROM computers WHERE id = ?',
      computerId,
    );
    // Compare against a fixed dummy hash when the row is missing so failure
    // timing does not reveal whether a computer id exists.
    const expected = row?.agent_secret_hash ?? '0'.repeat(64);
    const matches = timingSafeEqualHash(bearerSecret, expected);
    if (!row || !matches) throw unauthenticated('电脑凭据无效');
    return toComputer(row);
  }

  createPairingCode(agentSecret: string): CreatePairingCodeResponse {
    const secretHash = sha256Hex(agentSecret);
    const computer = this.db.get<ComputerRow>(
      'SELECT * FROM computers WHERE agent_secret_hash = ?',
      secretHash,
    );
    if (!computer || !timingSafeEqualHash(agentSecret, computer.agent_secret_hash)) {
      throw unauthenticated('电脑凭据无效');
    }

    const now = this.now();
    const timestamp = nowIso(now);
    const expiresAt = addSecondsIso(timestamp, PAIRING_CODE_TTL_SECONDS);

    const code = this.db.transaction(() => {
      this.db.run(
        `UPDATE pairing_codes
            SET consumed_at = ?
          WHERE computer_id = ? AND consumed_at IS NULL`,
        timestamp,
        computer.id,
      );

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = generatePairingCode();
        const codeHash = sha256Hex(candidate);
        try {
          this.db.run(
            `INSERT INTO pairing_codes (id, computer_id, code_hash, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            randomId('pair'),
            computer.id,
            codeHash,
            expiresAt,
            timestamp,
          );
          return candidate;
        } catch (error) {
          if (!isUniqueConstraintError(error)) throw error;
        }
      }
      throw new RelayError(500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后重试', true);
    });

    return {
      code,
      expiresAt,
      pairUrl: `${this.config.publicOrigin}/pair?code=${code}`,
    };
  }

  redeemPairing(code: string, deviceName: string): RedeemResult {
    return this.redeemInternal(code, { deviceName, native: null });
  }

  /**
   * Native pairing reuses redeemPairing's single-use, expiry and concurrency
   * protection. It creates a device + device_sessions row just like the web
   * flow, but returns an opaque Bearer token (only its hash is stored) and no
   * CSRF token, and its TTL is at least 30 days.
   */
  redeemNativePairing(code: string, input: NativePairInput): NativeRedeemResult {
    return this.redeemInternal(code, { deviceName: input.deviceName, native: input });
  }

  private redeemInternal(
    code: string,
    options: { deviceName: string; native: null },
  ): RedeemResult;
  private redeemInternal(
    code: string,
    options: { deviceName: string; native: NativePairInput },
  ): NativeRedeemResult;
  private redeemInternal(
    code: string,
    options: { deviceName: string; native: NativePairInput | null },
  ): RedeemResult | NativeRedeemResult {
    const now = this.now();
    const nowMs = now.getTime();
    const timestamp = nowIso(now);
    const codeHash = sha256Hex(code);
    const isNative = options.native !== null;

    return this.db.transaction(() => {
      const pairing = this.db.get<{
        id: string;
        computer_id: string;
        code_hash: string;
        expires_at: string;
        consumed_at: string | null;
      }>(
        `SELECT id, computer_id, code_hash, expires_at, consumed_at
           FROM pairing_codes
          WHERE code_hash = ?`,
        codeHash,
      );

      if (
        !pairing ||
        !timingSafeEqualHash(code, pairing.code_hash) ||
        pairing.consumed_at !== null ||
        Date.parse(pairing.expires_at) <= nowMs
      ) {
        throw pairingUnavailable();
      }

      const consumed = this.db.run(
        `UPDATE pairing_codes
            SET consumed_at = ?
          WHERE id = ? AND consumed_at IS NULL`,
        timestamp,
        pairing.id,
      );
      if (Number(consumed.changes) !== 1) throw pairingUnavailable();

      const computerRow = this.db.get<ComputerRow>(
        'SELECT * FROM computers WHERE id = ?',
        pairing.computer_id,
      );
      if (!computerRow) throw pairingUnavailable();

      const deviceId = randomId('dev');
      const sessionId = randomId('ses');
      const sessionToken = randomToken(32);
      const csrfToken = generateCsrfToken();
      const ttlSeconds = isNative
        ? Math.max(this.config.sessionTtlSeconds, NATIVE_MIN_TTL_SECONDS)
        : this.config.sessionTtlSeconds;
      const sessionExpiresAt = addSecondsIso(timestamp, ttlSeconds);
      const trimmedName = options.deviceName.trim();

      this.db.run(
        `INSERT INTO devices (id, computer_id, name, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`,
        deviceId,
        computerRow.id,
        trimmedName,
        timestamp,
        timestamp,
      );

      this.db.run(
        `INSERT INTO device_sessions (
           id, device_id, token_hash, csrf_token_hash, csrf_token, created_at, expires_at, last_seen_at,
           platform, app_version, installation_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId,
        deviceId,
        sha256Hex(sessionToken),
        // Native sessions never use CSRF: store an unguessable throwaway hash
        // and no plaintext token so nothing can satisfy verifyCsrf.
        sha256Hex(isNative ? randomToken(32) : csrfToken),
        isNative ? null : csrfToken,
        timestamp,
        sessionExpiresAt,
        timestamp,
        isNative ? 'ios' : null,
        isNative ? (options.native?.appVersion ?? null) : null,
        isNative ? (options.native?.installationId ?? null) : null,
      );

      const deviceRow: DeviceRow = {
        id: deviceId,
        computer_id: computerRow.id,
        name: trimmedName,
        created_at: timestamp,
        last_seen_at: timestamp,
        revoked_at: null,
      };

      const computer = toComputer(computerRow);
      const device = toDevice(deviceRow);

      if (isNative) {
        const familyId = randomId('rtf');
        const refreshToken = randomToken(32);
        const refreshExpiresAt = addSecondsIso(timestamp, NATIVE_REFRESH_TTL_SECONDS);
        this.db.run(
          `INSERT INTO refresh_tokens (
             id, family_id, device_id, session_id, token_hash, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          randomId('rft'),
          familyId,
          deviceId,
          sessionId,
          sha256Hex(refreshToken),
          timestamp,
          refreshExpiresAt,
        );
        const unsupportedCapabilities = parseCapabilities(
          computerRow.unsupported_capabilities_json ?? '[]',
        );
        const unsupportedSet = new Set(unsupportedCapabilities);
        return {
          response: {
            computer,
            device,
            capabilities: parseCapabilities(computerRow.capabilities_json).filter(
              (item) => !unsupportedSet.has(item),
            ),
            accessToken: sessionToken,
            expiresAt: sessionExpiresAt,
            refreshToken,
            refreshTokenExpiresAt: refreshExpiresAt,
            unsupportedCapabilities,
          },
          accessToken: sessionToken,
        } satisfies NativeRedeemResult;
      }

      return {
        response: { computer, device, csrfToken },
        sessionToken,
      } satisfies RedeemResult;
    });
  }

  authenticate(sessionToken: string | undefined): Principal {
    if (!sessionToken) throw unauthenticated();
    const tokenHash = sha256Hex(sessionToken);
    const row = this.db.get<SessionJoinRow>(
      `SELECT
         c.id AS id, c.name AS name, c.agent_secret_hash AS agent_secret_hash,
         c.agent_version AS agent_version, c.dsh_version AS dsh_version,
         c.capabilities_json AS capabilities_json,
         c.unsupported_capabilities_json AS unsupported_capabilities_json,
         c.status AS status,
         c.dsh_status AS dsh_status, c.last_seen_at AS last_seen_at,
         c.last_synced_at AS last_synced_at, c.created_at AS created_at,
         c.updated_at AS updated_at,
         s.id AS session_id, s.device_id AS device_id,
         s.token_hash AS session_token_hash, s.csrf_token_hash AS csrf_token_hash,
         s.created_at AS session_created_at, s.platform AS session_platform,
         s.csrf_token AS csrf_token,
         s.expires_at AS session_expires_at,
         s.last_seen_at AS session_last_seen_at,
         s.revoked_at AS session_revoked_at,
         d.name AS device_name, d.created_at AS device_created_at,
         d.last_seen_at AS device_last_seen_at, d.revoked_at AS device_revoked_at
       FROM device_sessions s
       JOIN devices d ON d.id = s.device_id
       JOIN computers c ON c.id = d.computer_id
       WHERE s.token_hash = ?`,
      tokenHash,
    );

    const nowMs = this.now().getTime();
    if (
      !row ||
      row.session_revoked_at !== null ||
      row.device_revoked_at !== null ||
      Date.parse(row.session_expires_at) <= nowMs ||
      !timingSafeEqualHash(sessionToken, row.session_token_hash)
    ) {
      throw unauthenticated();
    }

    // Native (Bearer) sessions must keep their minimum 30-day lifetime; a row
    // whose expiry was shortened below that is treated as invalid.
    if (row.session_platform === 'ios') {
      const createdMs = Date.parse(row.session_created_at);
      const expiresMs = Date.parse(row.session_expires_at);
      if (!Number.isFinite(createdMs) || expiresMs - createdMs < NATIVE_MIN_TTL_SECONDS * 1000) {
        throw unauthenticated();
      }
    }

    const timestamp = nowIso(this.now());
    this.db.run(
      'UPDATE device_sessions SET last_seen_at = ? WHERE id = ?',
      timestamp,
      row.session_id,
    );
    this.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', timestamp, row.device_id);

    const deviceRow: DeviceRow = {
      id: row.device_id,
      computer_id: row.id,
      name: row.device_name,
      created_at: row.device_created_at,
      last_seen_at: timestamp,
      revoked_at: null,
    };

    const unsupportedCapabilities = parseCapabilities(
      row.unsupported_capabilities_json ?? '[]',
    );
    const unsupportedSet = new Set(unsupportedCapabilities);
    return {
      computer: toComputer(pickComputerFields(row)),
      device: toDevice(deviceRow),
      capabilities: parseCapabilities(row.capabilities_json).filter(
        (item) => !unsupportedSet.has(item),
      ),
      unsupportedCapabilities,
      csrfToken: row.csrf_token ?? '',
      csrfTokenHash: row.csrf_token_hash,
      sessionId: row.session_id,
    };
  }

  /**
   * Rotate a native refresh token.
   *
   * - Each refresh token is single-use: using it creates a new access token
   *   (replacing the old one on the same device session) plus a new refresh
   *   token in the same family.
   * - Presenting an already-used token is treated as replay: the whole token
   *   family AND the device's sessions are revoked immediately, and the call
   *   fails with UNAUTHENTICATED. This "one device, one revocation" keeps a
   *   stolen refresh token from minting further access tokens.
   * - Everything runs inside one BEGIN IMMEDIATE transaction with conditional
   *   UPDATEs so concurrent refreshes rotate exactly once.
   */
  refreshNativeSession(refreshToken: string): NativeRefreshResponse {
    if (typeof refreshToken !== 'string' || refreshToken.length < 16 || refreshToken.length > 512) {
      throw unauthenticated();
    }
    const tokenHash = sha256Hex(refreshToken);
    const now = this.now();
    const nowMs = now.getTime();
    const timestamp = nowIso(now);

    type Outcome =
      | { readonly kind: 'ok'; readonly response: NativeRefreshResponse }
      | {
          readonly kind: 'fail';
          readonly revoke?: {
            readonly familyId: string;
            readonly deviceId: string;
            readonly replay: boolean;
          };
        };

    // Side effects that must survive a failed refresh (family/permanent
    // revocation on replay) are returned from the transaction instead of being
    // performed inside it, because throwing inside BEGIN IMMEDIATE rolls the
    // whole unit back. They are then applied in their own committed write.
    const outcome: Outcome = this.db.transaction(() => {
      const row = this.db.get<{
        id: string;
        family_id: string;
        device_id: string;
        session_id: string;
        token_hash: string;
        expires_at: string;
        used_at: string | null;
        revoked_at: string | null;
      }>(
        `SELECT id, family_id, device_id, session_id, token_hash, expires_at, used_at, revoked_at
           FROM refresh_tokens WHERE token_hash = ?`,
        tokenHash,
      );
      if (!row || !timingSafeEqualHash(refreshToken, row.token_hash)) {
        return { kind: 'fail' };
      }

      if (row.used_at !== null) {
        // Replay of an already-rotated token. Within a short grace window we
        // treat it as a benign concurrent retry (e.g. two tabs refreshing at
        // once) and simply reject it; after the window it is a real replay and
        // revokes the whole token family plus the device's sessions.
        const usedMs = Date.parse(row.used_at);
        const withinGrace =
          Number.isFinite(usedMs) && nowMs - usedMs <= REFRESH_REPLAY_GRACE_MS;
        if (withinGrace) return { kind: 'fail' };
        return {
          kind: 'fail',
          revoke: { familyId: row.family_id, deviceId: row.device_id, replay: true },
        };
      }
      if (row.revoked_at !== null || Date.parse(row.expires_at) <= nowMs) {
        return {
          kind: 'fail',
          revoke: { familyId: row.family_id, deviceId: row.device_id, replay: false },
        };
      }

      const device = this.db.get<{ revoked_at: string | null; computer_id: string }>(
        'SELECT revoked_at, computer_id FROM devices WHERE id = ?',
        row.device_id,
      );
      const session = this.db.get<{
        revoked_at: string | null;
        expires_at: string;
        platform: string | null;
        device_id: string;
      }>(
        'SELECT revoked_at, expires_at, platform, device_id FROM device_sessions WHERE id = ?',
        row.session_id,
      );
      if (
        !device ||
        device.revoked_at !== null ||
        !session ||
        session.device_id !== row.device_id ||
        session.revoked_at !== null ||
        session.platform !== 'ios'
      ) {
        // Note: the session's access-token expiry is intentionally NOT checked
        // here. Refreshing after the access token expired is the whole point of
        // a refresh token; only revocation, device revocation and family state
        // invalidate it.
        return { kind: 'fail' };
      }

      const consumed = this.db.run(
        `UPDATE refresh_tokens
            SET used_at = ?
          WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
        timestamp,
        row.id,
      );
      if (Number(consumed.changes) !== 1) {
        // Lost a race with another refresh of the same token: treat as replay.
        return {
          kind: 'fail',
          revoke: { familyId: row.family_id, deviceId: row.device_id, replay: true },
        };
      }

      const nextAccessToken = randomToken(32);
      const ttlSeconds = Math.max(this.config.sessionTtlSeconds, NATIVE_MIN_TTL_SECONDS);
      const nextExpiresAt = addSecondsIso(timestamp, ttlSeconds);

      const nextRefreshToken = randomToken(32);
      const nextRefreshId = randomId('rft');
      const nextRefreshExpiresAt = addSecondsIso(timestamp, NATIVE_REFRESH_TTL_SECONDS);

      const rotated = this.db.run(
        `UPDATE device_sessions
            SET token_hash = ?, expires_at = ?, last_seen_at = ?
          WHERE id = ? AND device_id = ? AND revoked_at IS NULL`,
        sha256Hex(nextAccessToken),
        nextExpiresAt,
        timestamp,
        row.session_id,
        row.device_id,
      );
      if (Number(rotated.changes) !== 1) return { kind: 'fail' };

      this.db.run(
        `INSERT INTO refresh_tokens (
           id, family_id, device_id, session_id, token_hash, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        nextRefreshId,
        row.family_id,
        row.device_id,
        row.session_id,
        sha256Hex(nextRefreshToken),
        timestamp,
        nextRefreshExpiresAt,
      );
      this.db.run(
        'UPDATE refresh_tokens SET replaced_by_id = ? WHERE id = ?',
        nextRefreshId,
        row.id,
      );
      this.db.run(
        'UPDATE devices SET last_seen_at = ? WHERE id = ?',
        timestamp,
        row.device_id,
      );

      return {
        kind: 'ok',
        response: {
          accessToken: nextAccessToken,
          expiresAt: nextExpiresAt,
          refreshToken: nextRefreshToken,
          refreshTokenExpiresAt: nextRefreshExpiresAt,
          tokenType: 'Bearer',
        },
      };
    });

    if (outcome.kind === 'ok') return outcome.response;
    if (outcome.revoke !== undefined) {
      const revoke = outcome.revoke;
      this.db.transaction(() => {
        this.revokeRefreshFamily(revoke.familyId, revoke.deviceId, timestamp, revoke.replay);
      });
    }
    throw unauthenticated();
  }

  private revokeRefreshFamily(
    familyId: string,
    deviceId: string,
    timestamp: string,
    replay: boolean,
  ): void {
    this.db.run(
      `UPDATE refresh_tokens
          SET revoked_at = COALESCE(revoked_at, ?),
              replay_detected_at = CASE WHEN ? = 1 THEN COALESCE(replay_detected_at, ?)
                                        ELSE replay_detected_at END
        WHERE family_id = ?`,
      timestamp,
      replay ? 1 : 0,
      timestamp,
      familyId,
    );
    if (!replay) return;
    this.db.run(
      'UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
      timestamp,
      deviceId,
    );
    this.db.run(
      'UPDATE device_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?',
      timestamp,
      deviceId,
    );
  }

  verifyCsrf(principal: Principal, token: string | undefined): boolean {
    if (!token) return false;
    return timingSafeEqualHash(token, principal.csrfTokenHash);
  }

  /** True when the session behind a realtime ticket is still active. */
  isSessionActive(sessionId: string): boolean {
    const row = this.db.get<{
      revoked_at: string | null;
      expires_at: string;
      device_revoked_at: string | null;
    }>(
      `SELECT s.revoked_at AS revoked_at, s.expires_at AS expires_at,
              d.revoked_at AS device_revoked_at
         FROM device_sessions s
         JOIN devices d ON d.id = s.device_id
        WHERE s.id = ?`,
      sessionId,
    );
    if (!row) return false;
    if (row.revoked_at !== null || row.device_revoked_at !== null) return false;
    return Date.parse(row.expires_at) > this.now().getTime();
  }

  listDevices(principal: Principal): Device[] {
    const rows = this.db.all<DeviceRow>(
      `SELECT id, computer_id, name, created_at, last_seen_at, revoked_at
         FROM devices
        WHERE computer_id = ? AND revoked_at IS NULL
        ORDER BY created_at ASC, id ASC`,
      principal.device.computerId,
    );
    return rows.map((row) => toDevice(row));
  }

  revokeDevice(principal: Principal, deviceId: string): { revokedCurrent: boolean } {
    const timestamp = nowIso(this.now());
    const computerId = principal.device.computerId;
    let revokedCurrent = false;

    this.db.transaction(() => {
      const owned = this.db.get<{ id: string }>(
        'SELECT id FROM devices WHERE id = ? AND computer_id = ?',
        deviceId,
        computerId,
      );
      if (!owned) return;

      this.db.run(
        `UPDATE devices
            SET revoked_at = COALESCE(revoked_at, ?)
          WHERE id = ? AND computer_id = ?`,
        timestamp,
        deviceId,
        computerId,
      );
      this.db.run(
        `UPDATE device_sessions
            SET revoked_at = COALESCE(revoked_at, ?)
          WHERE device_id = ?`,
        timestamp,
        deviceId,
      );
      this.db.run(
        `UPDATE refresh_tokens
            SET revoked_at = COALESCE(revoked_at, ?)
          WHERE device_id = ?`,
        timestamp,
        deviceId,
      );
      revokedCurrent = deviceId === principal.device.id;
    });

    return { revokedCurrent };
  }
}

function pickComputerFields(row: SessionJoinRow): ComputerRow {
  return {
    id: row.id,
    name: row.name,
    agent_secret_hash: row.agent_secret_hash,
    agent_version: row.agent_version,
    dsh_version: row.dsh_version,
    capabilities_json: row.capabilities_json,
    unsupported_capabilities_json: row.unsupported_capabilities_json,
    status: row.status,
    dsh_status: row.dsh_status,
    last_seen_at: row.last_seen_at,
    last_synced_at: row.last_synced_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toComputer(row: ComputerRow): Computer {
  const dshVersion = row.dsh_version.trim();
  return {
    id: row.id,
    name: row.name,
    status: row.status as ComputerStatus,
    ...(row.last_seen_at !== null ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
    agentVersion: row.agent_version,
    dsh: {
      status: row.dsh_status as DshStatus,
      ...(dshVersion.length > 0 ? { version: dshVersion } : {}),
    },
  };
}

function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    computerId: row.computer_id,
    name: row.name,
    createdAt: row.created_at,
    ...(row.last_seen_at !== null ? { lastSeenAt: row.last_seen_at } : {}),
  };
}

function parseCapabilities(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('UNIQUE constraint failed') ||
      (error as Error & { errcode?: number }).errcode === 2067)
  );
}
