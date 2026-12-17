-- Relay persistence baseline. Statements are idempotent so the migration can be
-- safely replayed during recovery; applied migrations are also tracked.

CREATE TABLE IF NOT EXISTS computers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  agent_secret_hash TEXT NOT NULL UNIQUE,
  agent_version TEXT NOT NULL,
  dsh_version TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline')),
  dsh_status TEXT NOT NULL DEFAULT 'unavailable'
    CHECK (dsh_status IN ('ready', 'unavailable', 'incompatible')),
  last_seen_at TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_computer_active
  ON pairing_codes (computer_id, consumed_at, expires_at);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_devices_computer
  ON devices (computer_id, revoked_at);

CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_device
  ON device_sessions (device_id, revoked_at);

CREATE TABLE IF NOT EXISTS workspaces (
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (computer_id, id)
);

CREATE TABLE IF NOT EXISTS session_snapshots (
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  detail_json TEXT,
  sequence INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (computer_id, session_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (computer_id, session_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_events_computer_session_sequence
  ON events (computer_id, session_id, sequence);
CREATE INDEX IF NOT EXISTS idx_events_created_at
  ON events (created_at);

CREATE TABLE IF NOT EXISTS commands (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  session_id TEXT,
  state TEXT NOT NULL
    CHECK (state IN ('queued', 'delivered', 'applying', 'applied', 'rejected', 'uncertain')),
  client_message_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  failure_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commands_computer_state
  ON commands (computer_id, state, updated_at);

CREATE TABLE IF NOT EXISTS idempotency_records (
  id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  command_id TEXT REFERENCES commands(id) ON DELETE SET NULL,
  response_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_computer
  ON idempotency_records (computer_id, idempotency_key);
