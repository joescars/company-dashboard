import { evaluateAlertsAndDigest } from './alerts.js';
import { latestSnapshot } from './db.js';
import { listEnabledSources, refreshAndStoreSource } from '../routes/sources.js';

/**
 * Lightweight background poller that refreshes enabled sources every 30 minutes
 * (configurable via POLL_INTERVAL_MINUTES; set 0 to disable) so SQLite always
 * has ~24h-ago snapshots for "same time yesterday" pace comparisons even when
 * no browser tab is open.
 */

export const DEFAULT_POLL_INTERVAL_MS = 30 * 60 * 1000;
const FRESHNESS_SLACK_MS = 60 * 1000;

export function resolvePollIntervalMs(env = process.env) {
  const raw = env.POLL_INTERVAL_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_POLL_INTERVAL_MS;
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round(minutes * 60 * 1000);
}

export function startSourcePoller(
  config,
  {
    intervalMs = resolvePollIntervalMs(),
    initialDelayMs = 60 * 1000,
    fetchImpl,
    env = process.env,
    now = () => new Date(),
    refreshSource = refreshAndStoreSource,
    evaluateAlerts = evaluateAlertsAndDigest,
    log = console,
  } = {},
) {
  let stopped = false;
  let running = false;
  let delayTimer = null;
  let intervalTimer = null;
  const failStreaks = new Map();

  async function runOnce() {
    if (stopped || running) return [];
    const enabled = listEnabledSources(config);
    if (enabled.length === 0) return [];

    running = true;
    const results = [];
    try {
      const currentMs = now().getTime();
      const freshnessCutoffMs = Math.max(0, intervalMs - FRESHNESS_SLACK_MS);

      // Sequential on purpose: avoids bursting rate-limited third-party APIs.
      for (const sourceKey of enabled) {
        if (stopped) break;
        if (freshnessCutoffMs > 0) {
          const latest = latestSnapshot(null, sourceKey);
          const latestMs = latest?.fetchedAt ? Date.parse(latest.fetchedAt) : NaN;
          if (Number.isFinite(latestMs) && currentMs - latestMs < freshnessCutoffMs) {
            results.push({ source: sourceKey, skipped: true });
            continue;
          }
        }
        try {
          const outcome = await refreshSource(sourceKey, config, { fetchImpl, env, now });
          const ok = outcome.body?.ok ?? false;
          if (ok) {
            failStreaks.set(sourceKey, 0);
          } else {
            failStreaks.set(sourceKey, (failStreaks.get(sourceKey) ?? 0) + 1);
          }
          results.push({ source: sourceKey, skipped: false, ok });
          if (!ok && outcome.body?.message) {
            log?.warn?.(`[poller] ${sourceKey} refresh failed: ${outcome.body.message}`);
          }
        } catch (error) {
          failStreaks.set(sourceKey, (failStreaks.get(sourceKey) ?? 0) + 1);
          results.push({ source: sourceKey, skipped: false, ok: false, error: error.message });
          log?.warn?.(`[poller] ${sourceKey} error: ${error.message}`);
        }
      }

      if (!stopped && String(env?.ALERT_WEBHOOK_URL ?? '').trim()) {
        try {
          await evaluateAlerts(config, { env, now, fetchImpl, failStreaks, log });
        } catch (error) {
          log?.warn?.(`[poller] alert evaluation error: ${error.message}`);
        }
      }
    } finally {
      running = false;
    }
    return results;
  }

  function stop() {
    stopped = true;
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  if (intervalMs > 0) {
    delayTimer = setTimeout(() => {
      delayTimer = null;
      if (stopped) return;
      void runOnce();
      intervalTimer = setInterval(() => {
        void runOnce();
      }, intervalMs);
      intervalTimer.unref?.();
    }, initialDelayMs);
    delayTimer.unref?.();
  }

  return { stop, runOnce, intervalMs };
}
