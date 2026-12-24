import { Router } from 'express';

import {
  getSourceState,
  latestSnapshot,
  listDailyRollups,
  recordSourceResult,
  saveSnapshot,
  snapshotNear,
  upsertDailyRollup,
} from '../lib/db.js';
import { extractDailyRollups } from '../lib/rollups.js';
import { localIsoDate, shiftIsoDate } from '../lib/time.js';
import { buildWidgetSummary, loadSummarySnapshots } from '../lib/widget-summary.js';
import { requireAuth } from '../middleware/auth.js';
import { adsenseConfigFromApp, fetchAdSense } from '../sources/adsense.js';
import { azureConfigFromApp, fetchAzure } from '../sources/azure.js';
import { cloudflareConfigFromApp, fetchCloudflare } from '../sources/cloudflare.js';
import { fetchGa4, ga4ConfigFromApp } from '../sources/ga4.js';
import { fetchOpenRouter, openRouterConfigFromApp } from '../sources/openrouter.js';
import {
  fetchSearchConsole,
  querySearchConsoleKeywordDetail,
  querySearchConsoleKeywords,
} from '../sources/searchConsole.js';
import {
  fetchSimpleAnalytics,
  simpleAnalyticsConfigFromApp,
} from '../sources/simpleAnalytics.js';

/**
 * Source data endpoints.
 *
 * Every route here is guarded by requireAuth. The refresh route is a write:
 * it sits behind the app-level CSRF middleware (mounted on /api before this
 * router), so a state-changing POST must carry the session's X-CSRF-Token.
 *
 *   GET  /api/sources/:source          latest cached snapshot + source health
 *   POST /api/sources/:source/refresh  fetch now, persist, return the result
 *
 * A disabled/unconfigured source returns 503 with a clear reason rather than
 * pretending to have data.
 */

/**
 * Registry: one entry per supported source, wiring config + fetcher.
 *
 * `payloadOf` lets a source store just its useful data in the snapshot row
 * instead of the whole fetch envelope (Search Console returns `{ok, data}`,
 * while Azure/OpenRouter already return the payload itself).
 */
const SOURCES = {
  azure: {
    label: 'Azure',
    isEnabled: (config) => Boolean(config?.sources?.azure?.enabled),
    buildFetcherConfig: (config, env) => azureConfigFromApp(config, env),
    fetch: fetchAzure,
  },
  openrouter: {
    label: 'OpenRouter',
    isEnabled: (config) => Boolean(config?.sources?.openrouter?.enabled),
    buildFetcherConfig: (config, env) => openRouterConfigFromApp(config, env),
    fetch: fetchOpenRouter,
  },
  searchConsole: {
    label: 'Search Console',
    isEnabled: (config) => Boolean(config?.sources?.searchConsole?.enabled),
    buildFetcherConfig: (config) => ({
      siteUrl: config?.sources?.searchConsole?.config?.siteUrl ?? null,
      timeZone: config?.timeZone ?? undefined,
    }),
    fetch: (fetcherConfig, { fetchImpl } = {}) =>
      fetchSearchConsole(fetcherConfig.siteUrl, { fetchImpl, timeZone: fetcherConfig.timeZone }),
    payloadOf: (result) => result.data ?? result,
  },
  ga4: {
    label: 'Google Analytics 4',
    isEnabled: (config) => Boolean(config?.sources?.ga4?.enabled),
    buildFetcherConfig: (config, env) => ga4ConfigFromApp(config, env),
    fetch: fetchGa4,
  },
  adsense: {
    label: 'AdSense',
    isEnabled: (config) => Boolean(config?.sources?.adsense?.enabled),
    buildFetcherConfig: (config, env) => adsenseConfigFromApp(config, env),
    fetch: fetchAdSense,
  },
  simpleAnalytics: {
    label: 'Simple Analytics',
    isEnabled: (config) => Boolean(config?.sources?.simpleAnalytics?.enabled),
    buildFetcherConfig: (config, env) => simpleAnalyticsConfigFromApp(config, env),
    fetch: fetchSimpleAnalytics,
  },
  cloudflare: {
    label: 'Cloudflare',
    isEnabled: (config) => Boolean(config?.sources?.cloudflare?.enabled),
    buildFetcherConfig: (config, env) => cloudflareConfigFromApp(config, env),
    fetch: fetchCloudflare,
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Look up the snapshot stored ~24h before `fetchedAt` (within ±45 min). */
function sameTimeYesterdayOf(source, fetchedAt) {
  if (!fetchedAt) return null;
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms)) return null;
  const prev = snapshotNear(null, source, new Date(ms - DAY_MS).toISOString());
  return prev ? { id: prev.id, fetchedAt: prev.fetchedAt, payload: prev.payload } : null;
}

/** Look up the snapshot stored ~7d before `fetchedAt` (within ±45 min). */
function sameTimeLastWeekOf(source, fetchedAt) {
  if (!fetchedAt) return null;
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms)) return null;
  const prev = snapshotNear(null, source, new Date(ms - 7 * DAY_MS).toISOString());
  return prev ? { id: prev.id, fetchedAt: prev.fetchedAt, payload: prev.payload } : null;
}

function mergeHistorySeries(rows) {
  const byDate = new Map();
  for (const row of rows) {
    const entry = byDate.get(row.date) ?? {
      date: row.date,
      visitors: null,
      pageviews: null,
      clicks: null,
      adRevenue: null,
      aiSpend: null,
      wafEvents: null,
    };
    const m = row.metrics ?? {};
    switch (row.source) {
      case 'ga4':
        if (m.totalUsers != null) entry.visitors = m.totalUsers;
        if (m.screenPageViews != null) entry.pageviews = m.screenPageViews;
        break;
      case 'simpleAnalytics':
        if (entry.visitors == null && m.visitors != null) entry.visitors = m.visitors;
        if (entry.pageviews == null && m.pageviews != null) entry.pageviews = m.pageviews;
        break;
      case 'searchConsole':
        if (m.clicks != null) entry.clicks = m.clicks;
        break;
      case 'adsense':
        if (m.estimatedEarnings != null) entry.adRevenue = m.estimatedEarnings;
        break;
      case 'openrouter':
        if (m.usage != null) entry.aiSpend = m.usage;
        break;
      case 'cloudflare':
        if (m.wafEvents != null) entry.wafEvents = m.wafEvents;
        break;
      default:
        break;
    }
    byDate.set(row.date, entry);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Source keys currently enabled by `config`. */
export function listEnabledSources(config) {
  return Object.entries(SOURCES)
    .filter(([, entry]) => entry.isEnabled(config))
    .map(([key]) => key);
}

/**
 * Fetch one source, persist its snapshot on success, and update source health.
 * Shared by POST /api/sources/:source/refresh and the background poller.
 */
export async function refreshAndStoreSource(
  sourceKey,
  config,
  { fetchImpl, env = process.env, now } = {},
) {
  const entry = SOURCES[sourceKey];
  if (!entry) {
    return { status: 404, body: { error: 'unknown_source', message: `There is no source named "${sourceKey}".` } };
  }

  if (!entry.isEnabled(config)) {
    return {
      status: 503,
      body: {
        error: 'source_not_configured',
        message: `${entry.label} is not enabled. Add its credentials and identifiers to enable it.`,
      },
    };
  }

  let result;
  try {
    const fetcherConfig = entry.buildFetcherConfig(config, env);
    result = await entry.fetch(fetcherConfig, { fetchImpl, ...(now ? { now: () => now() } : {}) });
  } catch (error) {
    // A configuration/programmer error, not an upstream failure.
    recordSourceResult(null, sourceKey, { ok: false, error: error.message });
    return {
      status: 500,
      body: {
        error: 'source_fetch_failed',
        message: error.message,
      },
    };
  }

  const payload = entry.payloadOf ? entry.payloadOf(result) : result;
  const saved = result.ok
    ? saveSnapshot(null, sourceKey, payload, {
        fetchedAt: result.fetchedAt || new Date().toISOString(),
      })
    : null;

  recordSourceResult(null, sourceKey, {
    ok: result.ok,
    error: result.ok ? null : summarizeErrors(result),
  });

  const fetchedAt = saved?.fetchedAt ?? result.fetchedAt ?? null;
  if (saved) {
    const rollups = extractDailyRollups(sourceKey, payload, {
      fetchedAt,
      timeZone: config?.timeZone ?? 'UTC',
    });
    for (const row of rollups) {
      upsertDailyRollup(null, row.date, sourceKey, row.metrics, { updatedAt: fetchedAt });
    }
  }

  const body = {
    source: sourceKey,
    ok: result.ok,
    saved: Boolean(saved),
    fetchedAt,
    snapshotId: saved?.id ?? null,
    health: healthOf(sourceKey),
    data: payload,
    sameTimeYesterday: sameTimeYesterdayOf(sourceKey, fetchedAt),
    sameTimeLastWeek: sameTimeLastWeekOf(sourceKey, fetchedAt),
  };

  if (!result.ok) {
    body.error = 'source_fetch_failed';
    body.message = summarizeErrors(result);
  }

  return { status: result.ok ? 200 : 502, body };
}

/**
 * Run a live fetch for one source without writing snapshots or mutating
 * source_state. Used by POST /api/admin/test-source/:source.
 */
export async function testSourceLive(
  sourceKey,
  config,
  { fetchImpl, env = process.env, now } = {},
) {
  const entry = SOURCES[sourceKey];
  if (!entry) {
    return {
      status: 404,
      body: { error: 'unknown_source', message: `There is no source named "${sourceKey}".` },
    };
  }

  if (!entry.isEnabled(config)) {
    return {
      status: 503,
      body: {
        error: 'source_not_configured',
        message: `${entry.label} is not enabled. Add its credentials and identifiers to enable it.`,
      },
    };
  }

  const startedAt = Date.now();
  try {
    const fetcherConfig = entry.buildFetcherConfig(config, env);
    const result = await entry.fetch(fetcherConfig, {
      fetchImpl,
      ...(now ? { now: () => now() } : {}),
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const sections = {};
    if (result?.sections && typeof result.sections === 'object') {
      for (const [key, section] of Object.entries(result.sections)) {
        if (!section || typeof section !== 'object') continue;
        sections[key] = {
          ok: Boolean(section.ok),
          ...(section.error ? { error: String(section.error) } : {}),
        };
      }
    }
    const ok = Boolean(result?.ok);
    return {
      status: 200,
      body: {
        source: sourceKey,
        ok,
        latencyMs,
        sections,
        error: ok ? null : summarizeErrors(result),
      },
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      status: 200,
      body: {
        source: sourceKey,
        ok: false,
        latencyMs,
        sections: {},
        error: error.message || String(error),
      },
    };
  }
}

/** Allow tests (and callers) to inject a fetch implementation. */
export function sourcesRouter(config, { fetchImpl, env = process.env, now } = {}) {
  const router = Router();

  router.use(requireAuth);

  // Shared summary payload backing both the dashboard unified strip and the
  // mobile widget endpoint. Registered before `/:source` so it is never shadowed.
  router.get('/summary', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const baseline = req.query.baseline === '7d' ? '7d' : 'yesterday';
    const snapshotsBySource = loadSummarySnapshots(config);
    const summary = buildWidgetSummary(config, snapshotsBySource, {
      now: now ? now() : new Date(),
      baseline,
    });
    return res.json(summary);
  });

  // Interactive Search Console keyword explorer endpoints. Registered before
  // `/:source` so they are never shadowed by the wildcard param.
  router.get('/searchConsole/keywords', async (req, res) => {
    const entry = SOURCES.searchConsole;
    if (!entry.isEnabled(config)) {
      return res.status(503).json({
        error: 'source_not_configured',
        message: 'Search Console is not enabled. Add its credentials and identifiers to enable it.',
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    const fetcherConfig = entry.buildFetcherConfig(config, env);
    const {
      preset,
      days,
      startDate,
      endDate,
      compare,
      searchType,
      device,
      country,
      query: queryFilter,
      queryOperator,
      page: pageFilter,
      limit,
      dataState,
    } = req.query;

    const result = await querySearchConsoleKeywords(fetcherConfig.siteUrl, {
      fetchImpl,
      now: now ? now() : undefined,
      timeZone: fetcherConfig.timeZone,
      preset: typeof preset === 'string' && preset ? preset : undefined,
      days: days !== undefined && days !== '' ? Number(days) : undefined,
      startDate: typeof startDate === 'string' && startDate ? startDate : undefined,
      endDate: typeof endDate === 'string' && endDate ? endDate : undefined,
      compare: compare !== 'false' && compare !== '0',
      searchType: typeof searchType === 'string' && searchType ? searchType : undefined,
      device: typeof device === 'string' && device ? device : undefined,
      country: typeof country === 'string' && country ? country : undefined,
      queryFilter: typeof queryFilter === 'string' ? queryFilter : undefined,
      queryOperator: typeof queryOperator === 'string' && queryOperator ? queryOperator : undefined,
      pageFilter: typeof pageFilter === 'string' ? pageFilter : undefined,
      rowLimit: limit !== undefined && limit !== '' ? Number(limit) : undefined,
      dataState: typeof dataState === 'string' && dataState ? dataState : undefined,
    });

    if (!result.ok) {
      const isValidation = /must both be|on or before|cannot exceed|is required/i.test(
        result.error || '',
      );
      return res.status(isValidation ? 400 : 502).json({
        error: isValidation ? 'invalid_parameters' : 'source_fetch_failed',
        message: result.error,
      });
    }

    return res.json(result.data);
  });

  router.get('/searchConsole/keywords/detail', async (req, res) => {
    const entry = SOURCES.searchConsole;
    if (!entry.isEnabled(config)) {
      return res.status(503).json({
        error: 'source_not_configured',
        message: 'Search Console is not enabled. Add its credentials and identifiers to enable it.',
      });
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) {
      return res.status(400).json({
        error: 'invalid_parameters',
        message: 'Query parameter "q" is required.',
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    const fetcherConfig = entry.buildFetcherConfig(config, env);
    const {
      preset,
      days,
      startDate,
      endDate,
      searchType,
      device,
      country,
      page: pageFilter,
      dataState,
    } = req.query;

    const result = await querySearchConsoleKeywordDetail(fetcherConfig.siteUrl, q, {
      fetchImpl,
      now: now ? now() : undefined,
      timeZone: fetcherConfig.timeZone,
      preset: typeof preset === 'string' && preset ? preset : undefined,
      days: days !== undefined && days !== '' ? Number(days) : undefined,
      startDate: typeof startDate === 'string' && startDate ? startDate : undefined,
      endDate: typeof endDate === 'string' && endDate ? endDate : undefined,
      searchType: typeof searchType === 'string' && searchType ? searchType : undefined,
      device: typeof device === 'string' && device ? device : undefined,
      country: typeof country === 'string' && country ? country : undefined,
      pageFilter: typeof pageFilter === 'string' ? pageFilter : undefined,
      dataState: typeof dataState === 'string' && dataState ? dataState : undefined,
    });

    if (!result.ok) {
      const isValidation = /must both be|on or before|cannot exceed|is required/i.test(
        result.error || '',
      );
      return res.status(isValidation ? 400 : 502).json({
        error: isValidation ? 'invalid_parameters' : 'source_fetch_failed',
        message: result.error,
      });
    }

    return res.json(result.data);
  });

  // Long-range daily rollup history. Registered before `/:source` so it is
  // never shadowed by the wildcard param. Never hits upstream APIs.
  router.get('/history', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawDays = req.query.days;
    const parsedDays =
      rawDays !== undefined && rawDays !== '' ? Number(rawDays) : 90;
    const days = Number.isFinite(parsedDays)
      ? Math.max(7, Math.min(365, Math.round(parsedDays)))
      : 90;
    const timeZone = config?.timeZone ?? 'UTC';
    const endDate = localIsoDate(now ? now() : new Date(), timeZone);
    const startDate = shiftIsoDate(endDate, -(days - 1));
    const rows = listDailyRollups(null, { startDate, endDate });
    const series = mergeHistorySeries(rows);
    return res.json({ days, startDate, endDate, series });
  });

  router.get('/:source', (req, res) => {
    const entry = SOURCES[req.params.source];
    if (!entry) return notFound(res, req.params.source);

    res.setHeader('Cache-Control', 'no-store');
    const snapshot = latestSnapshot(null, req.params.source);
    const payload = snapshot?.payload ?? null;
    const fetchedAt = snapshot?.fetchedAt ?? null;

    return res.json({
      source: req.params.source,
      enabled: entry.isEnabled(config),
      health: healthOf(req.params.source),
      // `snapshot` is the envelope; `data`/`fetchedAt` mirror its payload so
      // callers can read either shape without unwrapping.
      snapshot: snapshot
        ? { id: snapshot.id, fetchedAt: snapshot.fetchedAt, payload: snapshot.payload }
        : null,
      data: payload,
      fetchedAt,
      sameTimeYesterday: sameTimeYesterdayOf(req.params.source, fetchedAt),
      sameTimeLastWeek: sameTimeLastWeekOf(req.params.source, fetchedAt),
    });
  });

  router.post('/:source/refresh', async (req, res) => {
    const { status, body } = await refreshAndStoreSource(req.params.source, config, {
      fetchImpl,
      env,
      now,
    });
    return res.status(status).json(body);
  });

  return router;
}

function notFound(res, source) {
  return res.status(404).json({
    error: 'unknown_source',
    message: `There is no source named "${source}".`,
  });
}

/**
 * A normalized health object is always returned, even before the first fetch,
 * so the UI can render state without null checks.
 */
function healthOf(source) {
  const state = getSourceState(null, source);
  return {
    ok: Boolean(state?.lastSuccessAt) && !state?.lastError,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    lastError: state?.lastError ?? null,
    lastErrorAt: state?.lastErrorAt ?? null,
  };
}

/** Collapse a partial-failure result into one line for source_state. */
function summarizeErrors(result) {
  if (result.errors && typeof result.errors === 'object' && Object.keys(result.errors).length) {
    return Object.values(result.errors).join('; ').slice(0, 500);
  }
  if (result.error) {
    return String(result.error).slice(0, 500);
  }
  if (result.sections && typeof result.sections === 'object') {
    const unique = [
      ...new Set(
        Object.values(result.sections)
          .filter((section) => section && section.ok === false && section.error)
          .map((section) => String(section.error)),
      ),
    ];
    if (unique.length > 0) {
      return unique.join('; ').slice(0, 500);
    }
  }
  return 'source fetch produced no successful section';
}
