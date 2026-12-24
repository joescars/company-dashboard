CREATE TABLE IF NOT EXISTS alert_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_key   TEXT NOT NULL,
  sent_at    TEXT NOT NULL,
  digest_day TEXT,
  summary    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_history_rule_sent
  ON alert_history (rule_key, sent_at DESC);
