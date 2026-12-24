-- 004_daily_rollups: compact long-range daily metrics retained beyond raw snapshot pruning.

CREATE TABLE IF NOT EXISTS daily_rollups (
  date       TEXT NOT NULL,
  source     TEXT NOT NULL,
  metrics    TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (date, source)
);

CREATE INDEX IF NOT EXISTS idx_daily_rollups_source_date
  ON daily_rollups (source, date DESC);
