-- Native refresh tokens: single-use, rotated on every refresh. A token family
-- is revoked as soon as a previously used token is presented again (replay).
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  replaced_by_id TEXT,
  revoked_at TEXT,
  replay_detected_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family
  ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_device
  ON refresh_tokens (device_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session
  ON refresh_tokens (session_id);
