-- Lowest event id still available for replay after retention pruning. A client
-- asking for events older than this floor must resync instead of silently
-- missing updates.
CREATE TABLE IF NOT EXISTS event_floors (
  computer_id TEXT PRIMARY KEY REFERENCES computers(id) ON DELETE CASCADE,
  floor_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
