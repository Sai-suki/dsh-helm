-- Persist the driver acknowledgement for applied commands so clients can read
-- the applied outcome (sessionId/runId/receipt) from GET /api/commands/:id and
-- from `command.updated` even when a follow-up refresh fails.
ALTER TABLE commands ADD COLUMN result_json TEXT;
