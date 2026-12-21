import { Router } from 'express';

import {
  getSourceState,
  latestSnapshot,
  recordSourceResult,
  saveSnapshot,
  snapshotNear,
} from '../lib/db.js';
import { requireAuth } from '../middleware/auth.js';
import { adsenseConfigFromApp, fetchAdSense } from '../sources/adsense.js';
import { azureConfigFromApp, fetchAzure } from '../sources/azure.js';
import { cloudflareConfigFromApp, fetchCloudflare } from '../sources/cloudflare.js';
import { fetchGa4, ga4ConfigFromApp } from '../sources/ga4.js';
import { fetchOpenRouter, openRouterConfigFromApp } from '../sources/openrouter.js';
import { fetchSearchConsole } from '../sources/searchConsole.js';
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
  const body = {
    source: sourceKey,
    ok: result.ok,
    saved: Boolean(saved),
    fetchedAt,
    snapshotId: saved?.id ?? null,
    health: healthOf(sourceKey),
    data: payload,
    sameTimeYesterday: sameTimeYesterdayOf(sourceKey, fetchedAt),
  };

  if (!result.ok) {
    body.error = 'source_fetch_failed';
    body.message = summarizeErrors(result);
  }

  return { status: result.ok ? 200 : 502, body };
}

/** Allow tests (and callers) to inject a fetch implementation. */
export function sourcesRouter(config, { fetchImpl, env = process.env, now } = {}) {
  const router = Router();

  router.use(requireAuth);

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
  return result.error || 'source fetch produced no successful section';
}
