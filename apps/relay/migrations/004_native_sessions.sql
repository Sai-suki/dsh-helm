-- Native (SwiftUI) pairing reuses device_sessions with an opaque Bearer token
-- (only its hash is stored in token_hash). These nullable columns record which
-- sessions came from the native app for auditability; web sessions leave them NULL.
ALTER TABLE device_sessions ADD COLUMN platform TEXT;
ALTER TABLE device_sessions ADD COLUMN app_version TEXT;
ALTER TABLE device_sessions ADD COLUMN installation_id TEXT;
