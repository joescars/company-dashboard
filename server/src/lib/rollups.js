import { localIsoDate, shiftIsoDate } from './time.js';

/**
 * Pure extractors mapping each source's snapshot payload into
 * `{ date, metrics }[]` rows for the `daily_rollups` SQLite table.
 *
 * Kept side-effect-free so unit tests can verify every source shape directly.
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isoDateOf(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim().slice(0, 10);
  return ISO_DATE_RE.test(candidate) ? candidate : null;
}

/**
 * Extract daily rollup rows from a single source snapshot payload.
 *
 * @param {string} source
 * @param {object|null} payload
 * @param {{ fetchedAt?: string|null, timeZone?: string }} [options]
 * @returns {Array<{ date: string, metrics: Record<string, number|null> }>}
 */
export function extractDailyRollups(source, payload, { fetchedAt, timeZone = 'UTC' } = {}) {
  if (!payload || typeof payload !== 'object') return [];

  const anchorDate = fetchedAt ? new Date(fetchedAt) : new Date();
  const validAnchor = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
  const todayIso = localIsoDate(validAnchor, timeZone);
  const yesterdayIso = shiftIsoDate(todayIso, -1);

  const byDate = new Map();
  const put = (rawDate, metrics) => {
    const date = isoDateOf(rawDate);
    if (!date) return;
    const prev = byDate.get(date);
    byDate.set(date, prev ? { ...prev, ...metrics } : { ...metrics });
  };

  switch (source) {
    case 'ga4': {
      const daily = payload.sections?.daily;
      if (!daily?.ok) return [];
      if (daily.today && typeof daily.today === 'object') {
        put(daily.todayDate || todayIso, {
          totalUsers: num(daily.today.totalUsers),
          sessions: num(daily.today.sessions),
          screenPageViews: num(daily.today.screenPageViews),
        });
      }
      if (daily.yesterday && typeof daily.yesterday === 'object') {
        put(daily.yesterdayDate || yesterdayIso, {
          totalUsers: num(daily.yesterday.totalUsers),
          sessions: num(daily.yesterday.sessions),
          screenPageViews: num(daily.yesterday.screenPageViews),
        });
      }
      break;
    }

    case 'simpleAnalytics': {
      const daily = payload.sections?.daily;
      if (!daily?.ok || !Array.isArray(daily.days)) return [];
      for (const day of daily.days) {
        if (!day || typeof day !== 'object') continue;
        put(day.date, {
          visitors: num(day.visitors),
          pageviews: num(day.pageviews),
        });
      }
      break;
    }

    case 'searchConsole': {
      const daily = payload.daily;
      if (!daily || typeof daily !== 'object') return [];
      if (Array.isArray(daily.rows)) {
        for (const row of daily.rows) {
          if (!row || typeof row !== 'object') continue;
          put(row.date, {
            clicks: num(row.clicks),
            impressions: num(row.impressions),
            ctr: num(row.ctr),
            position: num(row.position),
          });
        }
      }
      for (const [entry, fallbackDate] of [
        [daily.previous, null],
        [daily.latest, null],
        [daily.yesterday, daily.yesterdayDate || yesterdayIso],
        [daily.today, daily.todayDate || todayIso],
      ]) {
        if (entry && typeof entry === 'object') {
          const entryDate = entry.date || fallbackDate;
          if (entryDate && !byDate.has(isoDateOf(entryDate))) {
            put(entryDate, {
              clicks: num(entry.clicks),
              impressions: num(entry.impressions),
              ctr: num(entry.ctr),
              position: num(entry.position),
            });
          }
        }
      }
      break;
    }

    case 'adsense': {
      const daily = payload.sections?.daily;
      if (!daily?.ok) return [];
      const rows = Array.isArray(daily.rows)
        ? daily.rows
        : Array.isArray(daily.days)
          ? daily.days
          : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        put(row.date, {
          estimatedEarnings: num(row.estimatedEarnings),
          pageViews: num(row.pageViews),
          impressions: num(row.impressions),
          clicks: num(row.clicks),
          rpm: num(row.rpm),
        });
      }
      break;
    }

    case 'openrouter': {
      const activity = payload.sections?.activity;
      const rows = activity?.ok
        ? Array.isArray(activity.daily)
          ? activity.daily
          : Array.isArray(activity.points)
            ? activity.points
            : []
        : [];
      if (rows.length > 0) {
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          put(row.date, { usage: num(row.usage) });
        }
      } else if (payload.sections?.key?.ok) {
        const usageDaily = num(payload.sections.key.usageDaily);
        if (usageDaily !== null) {
          put(todayIso, { usage: usageDaily });
        }
      }
      break;
    }

    case 'cloudflare': {
      const traffic = payload.sections?.traffic;
      if (traffic?.ok && Array.isArray(traffic.daily)) {
        for (const row of traffic.daily) {
          if (!row || typeof row !== 'object') continue;
          put(row.date, {
            requests: num(row.requests),
            cachedRequests: num(row.cachedRequests),
            threats: num(row.threats),
            wafEvents: null,
          });
        }
      }
      const waf = payload.sections?.waf;
      if (waf?.ok) {
        const wafEvents = num(waf.totalEvents);
        if (wafEvents !== null) {
          const existing = byDate.get(todayIso) ?? {
            requests: null,
            cachedRequests: null,
            threats: null,
            wafEvents: null,
          };
          byDate.set(todayIso, { ...existing, wafEvents });
        }
      }
      break;
    }

    default:
      return [];
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, metrics]) => ({ date, metrics }));
}
