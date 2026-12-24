-- 005_annotations: user-authored date annotations for sparklines and charts.

CREATE TABLE IF NOT EXISTS annotations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  date       TEXT NOT NULL,
  label      TEXT NOT NULL,
  category   TEXT NOT NULL DEFAULT 'general',
  notes      TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotations_date ON annotations (date DESC);
