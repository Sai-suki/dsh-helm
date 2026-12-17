-- Truthful capability reporting: the agent hello may declare capabilities that
-- the current driver does NOT support (e.g. questions.answer, session.create.title).
-- Relay stores that list alongside the supported capabilities so /api/me can
-- expose both without advertising unsupported actions as available.
ALTER TABLE computers ADD COLUMN unsupported_capabilities_json TEXT NOT NULL DEFAULT '[]';
