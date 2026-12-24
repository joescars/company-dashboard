import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeDb, getDb, runMigrations, saveSnapshot } from '../src/lib/db.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SNAPSHOT_RETENTION_DAYS,
  MIN_SNAPSHOT_RETENTION_DAYS,
  resolvePollIntervalMs,
  resolveSnapshotRetentionDays,
  startSourcePoller,
} from '../src/lib/poller.js';

function freshDb() {
  closeDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-poller-'));
  const db = getDb({ dataDir: dir });
  runMigrations(db);
  return { db, dir };
}

test('resolvePollIntervalMs defaults to 30m, honors positive minutes, and disables on 0', () => {
  assert.equal(resolvePollIntervalMs({}), DEFAULT_POLL_INTERVAL_MS);
  assert.equal(resolvePollIntervalMs({ POLL_INTERVAL_MINUTES: '15' }), 15 * 60 * 1000);
  assert.equal(resolvePollIntervalMs({ POLL_INTERVAL_MINUTES: '0' }), 0);
  assert.equal(resolvePollIntervalMs({ POLL_INTERVAL_MINUTES: '-5' }), 0);
});

test('startSourcePoller refreshes stale enabled sources sequentially and skips fresh ones', async () => {
  const { db, dir } = freshDb();
  try {
    const nowMs = Date.parse('2026-06-15T14:00:00.000Z');
    // ga4 was refreshed 5 minutes ago -> should be skipped.
    saveSnapshot(db, 'ga4', { ok: true }, { fetchedAt: '2026-06-15T13:55:00.000Z' });
    // adsense was refreshed 35 minutes ago -> should be refreshed.
    saveSnapshot(db, 'adsense', { ok: true }, { fetchedAt: '2026-06-15T13:25:00.000Z' });

    const config = {
      sources: {
        ga4: { enabled: true },
        adsense: { enabled: true },
        openrouter: { enabled: false },
      },
    };

    const called = [];
    const poller = startSourcePoller(config, {
      intervalMs: 30 * 60 * 1000,
      initialDelayMs: 60 * 60 * 1000,
      now: () => new Date(nowMs),
      log: { warn() {} },
      refreshSource: async (sourceKey) => {
        called.push(sourceKey);
        return { status: 200, body: { ok: true } };
      },
    });

    try {
      const results = await poller.runOnce();
      assert.deepEqual(called, ['adsense'], 'only stale enabled sources are polled');
      assert.deepEqual(results, [
        { source: 'ga4', skipped: true },
        { source: 'adsense', skipped: false, ok: true },
      ]);
      const status = poller.getStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.intervalMinutes, 30);
      assert.equal(status.running, false);
      assert.equal(status.lastRunAt, new Date(nowMs).toISOString());
      assert.equal(status.nextRunAt, new Date(nowMs + 30 * 60 * 1000).toISOString());
      assert.deepEqual(status.lastResults, results);
    } finally {
      poller.stop();
    }
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startSourcePoller isolates per-source failures so later sources still run', async () => {
  const { dir } = freshDb();
  try {
    const config = {
      sources: {
        ga4: { enabled: true },
        adsense: { enabled: true },
      },
    };
    const called = [];
    const poller = startSourcePoller(config, {
      intervalMs: 30 * 60 * 1000,
      initialDelayMs: 60 * 60 * 1000,
      log: { warn() {} },
      refreshSource: async (sourceKey) => {
        called.push(sourceKey);
        if (sourceKey === 'ga4') throw new Error('network down');
        return { status: 200, body: { ok: true } };
      },
    });

    try {
      const results = await poller.runOnce();
      assert.deepEqual(called, ['ga4', 'adsense']);
      assert.equal(results[0].ok, false);
      assert.equal(results[1].ok, true);
    } finally {
      poller.stop();
    }
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSnapshotRetentionDays defaults to 14, clamps >0 to min 8, and disables on 0', () => {
  assert.equal(resolveSnapshotRetentionDays({}), DEFAULT_SNAPSHOT_RETENTION_DAYS);
  assert.equal(resolveSnapshotRetentionDays({ SNAPSHOT_RETENTION_DAYS: '0' }), 0);
  assert.equal(resolveSnapshotRetentionDays({ SNAPSHOT_RETENTION_DAYS: '3' }), MIN_SNAPSHOT_RETENTION_DAYS);
  assert.equal(resolveSnapshotRetentionDays({ SNAPSHOT_RETENTION_DAYS: '30' }), 30);
});
