import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/**
 * SQLite persistence for cached source snapshots.
 *
 * Uses Node's built-in `node:sqlite` — no external dependency, no native build
 * step. The database lives under DATA_DIR (default './data') as
 * 'dashboard.sqlite', with WAL and foreign key enforcement enabled.
 *
 * Nothing here is wired into the HTTP app yet; this module is importable on
 * its own and safe to call from tests.
 */

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'db',
  'migrations',
);

const DEFAULT_DATA_DIR = './data';
const DB_FILENAME = 'dashboard.sqlite';

/** Cached singleton handle. */
let db = null;

/** Absolute database file path for a given data dir (exported for tests). */
export function resolveDbPath(dataDir = process.env.DATA_DIR || DEFAULT_DATA_DIR) {
  return path.join(path.resolve(dataDir), DB_FILENAME);
}

/**
 * Open (and cache) the database handle.
 *
 * The path is resolved once from DATA_DIR at first call; pass `dataDir` to
 * override it (tests use this instead of mutating the environment). Calling
 * again without arguments returns the existing handle.
 */
export function getDb({ dataDir } = {}) {
  if (db) return db;

  const targetDir = path.resolve(dataDir || process.env.DATA_DIR || DEFAULT_DATA_DIR);
  fs.mkdirSync(targetDir, { recursive: true });

  db = new DatabaseSync(path.join(targetDir, DB_FILENAME));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

/** Close and forget the cached handle. Safe to call when already closed. */
export function closeDb() {
  if (!db) return;
  try {
    db.close();
  } finally {
    db = null;
  }
}

/** Migration files, sorted by filename so 001 runs before 002. */
function migrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

/**
 * Apply every pending migration in filename order, recording each in
 * `schema_migrations`. Idempotent: already-applied files are skipped, so
 * calling this repeatedly is a no-op.
 *
 * @returns {string[]} names of the migrations applied by this call
 */
export function runMigrations(handle = getDb()) {
  handle.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const applied = new Set(
    handle.prepare('SELECT name FROM schema_migrations').all().map((row) => row.name),
  );

  const insert = handle.prepare('INSERT INTO schema_migrations (name) VALUES (?)');
  const ran = [];

  for (const name of migrationFiles()) {
    if (applied.has(name)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8');
    // Each migration is atomic: either the whole file lands, or none of it.
    handle.exec('BEGIN');
    try {
      handle.exec(sql);
      insert.run(name);
      handle.exec('COMMIT');
    } catch (error) {
      handle.exec('ROLLBACK');
      throw new Error(`migration ${name} failed: ${error.message}`);
    }
    ran.push(name);
  }

  return ran;
}

/**
 * Store a snapshot for `source`. Serializes the payload to JSON.
 *
 * Passing `fetchedAt` explicitly makes writes testable/deterministic;
 * otherwise the current time is used. Returns the stored row's id and
 * timestamp.
 */
export function saveSnapshot(handle, source, payload, { fetchedAt } = {}) {
  if (!source) throw new TypeError('saveSnapshot: source is required');

  const db_ = handle || getDb();
  const stamp = fetchedAt || new Date().toISOString();
  const json = JSON.stringify(payload ?? null);

  // Re-fetching the same source twice in the same millisecond should replace,
  // not explode — keep the newest payload for a (source, fetched_at) pair.
  const info = db_
    .prepare(
      `INSERT INTO snapshots (source, fetched_at, payload)
       VALUES (?, ?, ?)
       ON CONFLICT (source, fetched_at) DO UPDATE SET payload = excluded.payload`,
    )
    .run(source, stamp, json);

  const row = db_
    .prepare('SELECT id, source, fetched_at FROM snapshots WHERE source = ? AND fetched_at = ?')
    .get(source, stamp);

  return { id: row.id, source: row.source, fetchedAt: row.fetched_at, changes: info.changes };
}

/** Most recent snapshot for a source, or null when none exists. */
export function latestSnapshot(handle, source) {
  const db_ = handle || getDb();
  const row = db_
    .prepare(
      `SELECT id, source, fetched_at, payload
         FROM snapshots
        WHERE source = ?
        ORDER BY fetched_at DESC, id DESC
        LIMIT 1`,
    )
    .get(source);

  if (!row) return null;

  let payload;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    // A corrupt row must not take down the caller; surface the raw text.
    payload = null;
  }

  return {
    id: row.id,
    source: row.source,
    fetchedAt: row.fetched_at,
    payload,
    raw: row.payload,
  };
}

/**
 * Snapshot for `source` closest to `targetIso` within ±`windowMs` (default 45 min),
 * or null when no snapshot falls inside the window.
 */
export function snapshotNear(
  handle,
  source,
  targetIso,
  { windowMs = 45 * 60 * 1000 } = {},
) {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return null;

  const db_ = handle || getDb();
  const minIso = new Date(targetMs - windowMs).toISOString();
  const maxIso = new Date(targetMs + windowMs).toISOString();

  const row = db_
    .prepare(
      `SELECT id, source, fetched_at, payload
         FROM snapshots
        WHERE source = ?
          AND fetched_at >= ?
          AND fetched_at <= ?
        ORDER BY ABS(julianday(fetched_at) - julianday(?)) ASC, id DESC
        LIMIT 1`,
    )
    .get(source, minIso, maxIso, new Date(targetMs).toISOString());

  if (!row) return null;

  let payload;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }

  return {
    id: row.id,
    source: row.source,
    fetchedAt: row.fetched_at,
    payload,
    raw: row.payload,
  };
}

/**
 * Record the outcome of a fetch for a source.
 *
 * On success the success timestamp advances and the last error is cleared;
 * on failure the error and its timestamp are stored and the last success is
 * left untouched (so "last good data" stays readable).
 */
export function recordSourceResult(handle, source, { ok, error } = {}) {
  if (!source) throw new TypeError('recordSourceResult: source is required');

  const db_ = handle || getDb();
  const now = new Date().toISOString();

  if (ok) {
    db_
      .prepare(
        `INSERT INTO source_state (source, last_success_at, last_error, last_error_at)
         VALUES (?, ?, NULL, NULL)
         ON CONFLICT (source) DO UPDATE SET
           last_success_at = excluded.last_success_at,
           last_error      = NULL,
           last_error_at   = NULL`,
      )
      .run(source, now);
  } else {
    db_
      .prepare(
        `INSERT INTO source_state (source, last_success_at, last_error, last_error_at)
         VALUES (?, NULL, ?, ?)
         ON CONFLICT (source) DO UPDATE SET
           last_error    = excluded.last_error,
           last_error_at = excluded.last_error_at`,
      )
      .run(source, error === undefined || error === null ? null : String(error), now);
  }

  return getSourceState(handle, source);
}

/** Current stored state for one source, or null. */
export function getSourceState(handle, source) {
  const db_ = handle || getDb();
  const row = db_
    .prepare(
      `SELECT source, last_success_at, last_error, last_error_at
         FROM source_state
        WHERE source = ?`,
    )
    .get(source);

  if (!row) return null;

  return {
    source: row.source,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
  };
}

/** Record an alert or daily digest delivery in `alert_history`. */
export function recordAlertSent(handle, { ruleKey, sentAt, digestDay = null, summary } = {}) {
  if (!ruleKey) throw new TypeError('recordAlertSent: ruleKey is required');

  const db_ = handle || getDb();
  const stamp = sentAt || new Date().toISOString();
  const text = summary === undefined || summary === null ? '' : String(summary);
  const day = digestDay === undefined || digestDay === null || digestDay === '' ? null : String(digestDay);

  const info = db_
    .prepare(
      `INSERT INTO alert_history (rule_key, sent_at, digest_day, summary)
       VALUES (?, ?, ?, ?)`,
    )
    .run(ruleKey, stamp, day, text);

  return {
    id: Number(info.lastInsertRowid),
    ruleKey,
    sentAt: stamp,
    digestDay: day,
    summary: text,
  };
}

/** Most recent alert row recorded for `ruleKey`, or null when none exists. */
export function lastAlertForRule(handle, ruleKey) {
  if (!ruleKey) return null;

  const db_ = handle || getDb();
  const row = db_
    .prepare(
      `SELECT id, rule_key, sent_at, digest_day, summary
         FROM alert_history
        WHERE rule_key = ?
        ORDER BY sent_at DESC, id DESC
        LIMIT 1`,
    )
    .get(ruleKey);

  if (!row) return null;

  return {
    id: row.id,
    ruleKey: row.rule_key,
    sentAt: row.sent_at,
    digestDay: row.digest_day,
    summary: row.summary,
  };
}

/** Return true if a daily digest row has already been recorded for `digestDay`. */
export function hasDigestForDay(handle, digestDay) {
  if (!digestDay) return false;

  const db_ = handle || getDb();
  const row = db_
    .prepare('SELECT 1 AS found FROM alert_history WHERE digest_day = ? LIMIT 1')
    .get(String(digestDay));

  return Boolean(row);
}

/**
 * Insert or update a single `(date, source)` daily rollup row.
 */
export function upsertDailyRollup(handle, date, source, metrics, { updatedAt } = {}) {
  if (!date) throw new TypeError('upsertDailyRollup: date is required');
  if (!source) throw new TypeError('upsertDailyRollup: source is required');

  const db_ = handle || getDb();
  const stamp = updatedAt || new Date().toISOString();
  const payload = metrics && typeof metrics === 'object' ? metrics : {};
  const json = JSON.stringify(payload);

  db_
    .prepare(
      `INSERT INTO daily_rollups (date, source, metrics, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (date, source) DO UPDATE SET
         metrics    = excluded.metrics,
         updated_at = excluded.updated_at`,
    )
    .run(date, source, json, stamp);

  return { date, source, metrics: payload, updatedAt: stamp };
}

/**
 * Query daily rollup rows with optional `source`, `startDate`, and `endDate`
 * filters. Ordered ascending by date, then source.
 */
export function listDailyRollups(handle, { source, startDate, endDate } = {}) {
  const db_ = handle || getDb();
  const conditions = [];
  const params = [];

  if (source) {
    conditions.push('source = ?');
    params.push(source);
  }
  if (startDate) {
    conditions.push('date >= ?');
    params.push(startDate);
  }
  if (endDate) {
    conditions.push('date <= ?');
    params.push(endDate);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db_
    .prepare(
      `SELECT date, source, metrics, updated_at
         FROM daily_rollups
         ${where}
        ORDER BY date ASC, source ASC`,
    )
    .all(...params);

  return rows.map((row) => {
    let metrics = {};
    try {
      const parsed = JSON.parse(row.metrics);
      metrics = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      metrics = {};
    }
    return {
      date: row.date,
      source: row.source,
      metrics,
      updatedAt: row.updated_at,
    };
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Delete snapshot rows older than `now - retentionDays` while always
 * preserving at least the most recent snapshot row per source.
 *
 * Passing `retentionDays <= 0` disables pruning and returns `{ deleted: 0 }`.
 */
export function pruneOldSnapshots(handle, { retentionDays = 14, now } = {}) {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) {
    return { deleted: 0, cutoff: null };
  }

  const nowMs =
    now instanceof Date
      ? now.getTime()
      : typeof now === 'number'
        ? now
        : now
          ? Date.parse(now)
          : Date.now();
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = new Date(effectiveNowMs - days * DAY_MS).toISOString();

  const db_ = handle || getDb();
  const info = db_
    .prepare(
      `DELETE FROM snapshots
        WHERE fetched_at < ?
          AND id NOT IN (
            SELECT id FROM (
              SELECT id,
                     ROW_NUMBER() OVER (
                       PARTITION BY source
                       ORDER BY fetched_at DESC, id DESC
                     ) AS rn
                FROM snapshots
            )
            WHERE rn = 1
          )`,
    )
    .run(cutoff);

  return { deleted: info.changes, cutoff };
}

/** List all annotations, newest date first (then newest id). */
export function listAnnotations(handle) {
  const db_ = handle || getDb();
  const rows = db_
    .prepare(
      `SELECT id, date, label, category, notes, created_at
         FROM annotations
        ORDER BY date DESC, id DESC`,
    )
    .all();

  return rows.map((row) => ({
    id: row.id,
    date: row.date,
    label: row.label,
    category: row.category,
    notes: row.notes ?? null,
    createdAt: row.created_at,
  }));
}

/** Create a new annotation row and return the normalized record. */
export function createAnnotation(
  handle,
  { date, label, category = 'general', notes = null, createdAt } = {},
) {
  const db_ = handle || getDb();
  const stamp = createdAt || new Date().toISOString();
  const info = db_
    .prepare(
      `INSERT INTO annotations (date, label, category, notes, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(date, label, category, notes ?? null, stamp);

  return {
    id: Number(info.lastInsertRowid),
    date,
    label,
    category,
    notes: notes ?? null,
    createdAt: stamp,
  };
}

/** Delete an annotation by id. Returns true if a row was removed. */
export function deleteAnnotation(handle, id) {
  const db_ = handle || getDb();
  const info = db_.prepare('DELETE FROM annotations WHERE id = ?').run(id);
  return info.changes > 0;
}

/**
 * Basic storage diagnostics for the SQLite database: file size in bytes and
 * snapshot counts/range grouped by source. Never returns file paths.
 */
export function getDbStats(handle) {
  const db_ = handle || getDb();

  let sizeBytes = 0;
  try {
    const dbList = db_.prepare('PRAGMA database_list').all();
    const mainFile = dbList.find((entry) => entry.name === 'main')?.file;
    if (mainFile) {
      sizeBytes = fs.statSync(mainFile).size;
    }
  } catch {
    sizeBytes = 0;
  }

  const rows = db_
    .prepare(
      `SELECT source,
              COUNT(*) AS count,
              MIN(fetched_at) AS oldest_at,
              MAX(fetched_at) AS newest_at
         FROM snapshots
        GROUP BY source
        ORDER BY source ASC`,
    )
    .all();

  const bySource = {};
  let totalSnapshots = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    totalSnapshots += count;
    bySource[row.source] = {
      count,
      oldestAt: row.oldest_at ?? null,
      newestAt: row.newest_at ?? null,
    };
  }

  return { sizeBytes, totalSnapshots, bySource };
}
