/**
 * Cloudflare source: Edge HTTP/CDN traffic, WAF events, Workers invocations,
 * and Pages deployments.
 *
 * Four independently optional sections driven by which identifiers are set:
 *   - `traffic` (CLOUDFLARE_ZONE_ID)    — Zone GraphQL httpRequests1dGroups (28d)
 *   - `waf`     (CLOUDFLARE_ZONE_ID)    — Zone GraphQL firewallEventsAdaptiveGroups (24h)
 *   - `workers` (CLOUDFLARE_ACCOUNT_ID) — Account GraphQL workersInvocationsAdaptive (7d)
 *   - `pages`   (CLOUDFLARE_ACCOUNT_ID) — Account REST GET /pages/projects
 *
 * All requests authenticate with `Authorization: Bearer <token>`. Nothing here
 * throws for upstream HTTP, GraphQL, or network errors: each configured section
 * independently resolves to `{ ok: true, ... }` or `{ ok: false, error }`.
 * Unconfigured sections are omitted rather than marked errored.
 */

import { resolveTimeZone, shiftIsoDate, trailingPeriod } from '../lib/time.js';

export const SOURCE_KEY = 'cloudflare';

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const REST_BASE = 'https://api.cloudflare.com/client/v4';

const TRAFFIC_LOOKBACK_DAYS = 28;
const WAF_LOOKBACK_HOURS = 24;
const WORKERS_LOOKBACK_DAYS = 7;
const MAX_WAF_SOURCES = 8;
const MAX_WORKER_SCRIPTS = 10;
const MAX_PAGES_PROJECTS = 10;

const TRAFFIC_QUERY = `query ZoneTraffic($zoneTag: string!, $startDate: Date!, $endDate: Date!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequests1dGroups(
        limit: 30
        orderBy: [date_ASC]
        filter: { date_geq: $startDate, date_leq: $endDate }
      ) {
        dimensions { date }
        sum {
          requests
          bytes
          cachedRequests
          cachedBytes
          threats
          pageViews
          responseStatusMap { edgeResponseStatus requests }
        }
        uniq { uniques }
      }
    }
  }
}`;

const WAF_QUERY = `query ZoneWaf($zoneTag: string!, $since: Time!, $until: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      firewallEventsAdaptiveGroups(
        limit: 100
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        count
        dimensions { action source }
      }
    }
  }
}`;

const WORKERS_QUERY = `query AccountWorkers($accountTag: string!, $since: Time!, $until: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 1000
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        dimensions { date scriptName }
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
    }
  }
}`;

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, precision = 1e6) {
  return Math.round((Number(value) + Number.EPSILON) * precision) / precision;
}

function cleanStr(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeProjectList(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  return String(value)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Extract a short upstream error message from a Cloudflare response body. */
async function readErrorDetail(response) {
  try {
    const body = await response.json();
    const firstErr = Array.isArray(body?.errors) ? body.errors[0] : null;
    const message =
      firstErr?.message ??
      (typeof firstErr === 'string' ? firstErr : null) ??
      body?.error?.message ??
      body?.error ??
      body?.message;
    return message ? ` (${String(message).slice(0, 200)})` : '';
  } catch {
    return '';
  }
}

/** Execute one Cloudflare GraphQL query, checking HTTP status and body.errors. */
async function postGraphql(section, query, variables, { apiToken, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (error) {
    return { ok: false, error: `${section} request failed: ${error.message}` };
  }

  if (!response || !response.ok) {
    const detail = await readErrorDetail(response);
    return { ok: false, error: `${section} request failed with HTTP ${response?.status}${detail}` };
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: `${section} response was not valid JSON` };
  }

  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    const detail = body.errors
      .map((err) => err?.message || String(err))
      .filter(Boolean)
      .join('; ')
      .slice(0, 250);
    return { ok: false, error: `${section} GraphQL error: ${detail || 'unknown error'}` };
  }

  return { ok: true, data: body?.data ?? null };
}

/** Execute one Cloudflare REST v4 GET request, checking HTTP status and body.success. */
async function getRest(section, path, { apiToken, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(`${REST_BASE}${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      },
    });
  } catch (error) {
    return { ok: false, error: `${section} request failed: ${error.message}` };
  }

  if (!response || !response.ok) {
    const detail = await readErrorDetail(response);
    return { ok: false, error: `${section} request failed with HTTP ${response?.status}${detail}` };
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: `${section} response was not valid JSON` };
  }

  if (body?.success === false || (Array.isArray(body?.errors) && body.errors.length > 0)) {
    const detail = (body?.errors ?? [])
      .map((err) => err?.message || String(err))
      .filter(Boolean)
      .join('; ')
      .slice(0, 250);
    return { ok: false, error: `${section} API error: ${detail || 'request unsuccessful'}` };
  }

  return { ok: true, result: body?.result ?? null };
}

/** Build a normalized traffic bucket from raw counters. */
function makeTrafficBucket({
  requests = 0,
  cachedRequests = 0,
  bytes = 0,
  cachedBytes = 0,
  uniques = 0,
  pageViews = 0,
  threats = 0,
  errors4xx = 0,
  errors5xx = 0,
} = {}) {
  return {
    requests,
    cachedRequests,
    cacheHitRatio: requests > 0 ? round(cachedRequests / requests) : 0,
    bytes,
    cachedBytes,
    uniques,
    pageViews,
    threats,
    errors4xx,
    errors5xx,
  };
}

/**
 * Shape `httpRequests1dGroups` (or a full GraphQL `data` object) into
 * `{ totals, today, yesterday, daily }`.
 */
export function shapeTraffic(input, { todayDate = null, yesterdayDate = null } = {}) {
  const groups = Array.isArray(input)
    ? input
    : (input?.viewer?.zones?.[0]?.httpRequests1dGroups ?? []);

  const byDate = new Map();
  let totalRequests = 0;
  let totalCachedRequests = 0;
  let totalBytes = 0;
  let totalCachedBytes = 0;
  let totalUniques = 0;
  let totalPageViews = 0;
  let totalThreats = 0;
  let totalErrors4xx = 0;
  let totalErrors5xx = 0;

  for (const group of groups) {
    const date = group?.dimensions?.date ?? null;
    const sum = group?.sum ?? {};
    const requests = num(sum.requests) ?? 0;
    const cachedRequests = num(sum.cachedRequests) ?? 0;
    const bytes = num(sum.bytes) ?? 0;
    const cachedBytes = num(sum.cachedBytes) ?? 0;
    const threats = num(sum.threats) ?? 0;
    const pageViews = num(sum.pageViews) ?? 0;
    const uniques = num(group?.uniq?.uniques) ?? 0;

    let errors4xx = 0;
    let errors5xx = 0;
    const statusMap = Array.isArray(sum.responseStatusMap) ? sum.responseStatusMap : [];
    for (const entry of statusMap) {
      const status = num(entry?.edgeResponseStatus);
      const count = num(entry?.requests) ?? 0;
      if (status !== null && status >= 400 && status < 500) errors4xx += count;
      else if (status !== null && status >= 500 && status < 600) errors5xx += count;
    }

    totalRequests += requests;
    totalCachedRequests += cachedRequests;
    totalBytes += bytes;
    totalCachedBytes += cachedBytes;
    totalUniques += uniques;
    totalPageViews += pageViews;
    totalThreats += threats;
    totalErrors4xx += errors4xx;
    totalErrors5xx += errors5xx;

    if (date) {
      const existing = byDate.get(date) ?? {
        date,
        requests: 0,
        cachedRequests: 0,
        bytes: 0,
        cachedBytes: 0,
        uniques: 0,
        pageViews: 0,
        threats: 0,
        errors4xx: 0,
        errors5xx: 0,
      };
      existing.requests += requests;
      existing.cachedRequests += cachedRequests;
      existing.bytes += bytes;
      existing.cachedBytes += cachedBytes;
      existing.uniques += uniques;
      existing.pageViews += pageViews;
      existing.threats += threats;
      existing.errors4xx += errors4xx;
      existing.errors5xx += errors5xx;
      byDate.set(date, existing);
    }
  }

  const sortedDays = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const todayRow = todayDate ? byDate.get(todayDate) ?? null : null;
  const yesterdayRow = yesterdayDate ? byDate.get(yesterdayDate) ?? null : null;

  return {
    totals: makeTrafficBucket({
      requests: totalRequests,
      cachedRequests: totalCachedRequests,
      bytes: totalBytes,
      cachedBytes: totalCachedBytes,
      uniques: totalUniques,
      pageViews: totalPageViews,
      threats: totalThreats,
      errors4xx: totalErrors4xx,
      errors5xx: totalErrors5xx,
    }),
    today: todayRow ? makeTrafficBucket(todayRow) : null,
    yesterday: yesterdayRow ? makeTrafficBucket(yesterdayRow) : null,
    daily: sortedDays.map((day) => ({
      date: day.date,
      requests: day.requests,
      cachedRequests: day.cachedRequests,
      bytes: day.bytes,
      threats: day.threats,
      uniques: day.uniques,
    })),
  };
}

/**
 * Shape `firewallEventsAdaptiveGroups` (or a full GraphQL `data` object) into
 * `{ windowHours, totalEvents, byAction, bySource }`.
 */
export function shapeWaf(input, { windowHours = WAF_LOOKBACK_HOURS } = {}) {
  const groups = Array.isArray(input)
    ? input
    : (input?.viewer?.zones?.[0]?.firewallEventsAdaptiveGroups ?? []);

  let totalEvents = 0;
  const actionCounts = new Map();
  const sourceCounts = new Map();

  for (const group of groups) {
    const count = num(group?.count) ?? 0;
    totalEvents += count;

    const action = cleanStr(group?.dimensions?.action) ?? 'unknown';
    actionCounts.set(action, (actionCounts.get(action) ?? 0) + count);

    const source = cleanStr(group?.dimensions?.source) ?? 'unknown';
    sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + count);
  }

  const byAction = [...actionCounts.entries()]
    .map(([action, count]) => ({ action, count }))
    .sort((a, b) => b.count - a.count || (a.action < b.action ? -1 : 1));

  const bySource = [...sourceCounts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || (a.source < b.source ? -1 : 1))
    .slice(0, MAX_WAF_SOURCES);

  return {
    windowHours,
    totalEvents,
    byAction,
    bySource,
  };
}

/**
 * Shape `workersInvocationsAdaptive` (or a full GraphQL `data` object) into
 * `{ windowDays, totals, scripts, daily }`.
 */
export function shapeWorkers(input, { windowDays = WORKERS_LOOKBACK_DAYS } = {}) {
  const groups = Array.isArray(input)
    ? input
    : (input?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? []);

  let totalRequests = 0;
  let totalErrors = 0;
  let totalSubrequests = 0;
  const byScript = new Map();
  const byDate = new Map();

  for (const group of groups) {
    const sum = group?.sum ?? {};
    const requests = num(sum.requests) ?? 0;
    const errors = num(sum.errors) ?? 0;
    const subrequests = num(sum.subrequests) ?? 0;
    const cpuP99Us = num(group?.quantiles?.cpuTimeP99);

    totalRequests += requests;
    totalErrors += errors;
    totalSubrequests += subrequests;

    const scriptName = cleanStr(group?.dimensions?.scriptName) ?? 'unknown';
    const script = byScript.get(scriptName) ?? {
      scriptName,
      requests: 0,
      errors: 0,
      subrequests: 0,
      cpuTimeP99Us: null,
    };
    script.requests += requests;
    script.errors += errors;
    script.subrequests += subrequests;
    if (cpuP99Us !== null) {
      script.cpuTimeP99Us =
        script.cpuTimeP99Us === null ? cpuP99Us : Math.max(script.cpuTimeP99Us, cpuP99Us);
    }
    byScript.set(scriptName, script);

    const date = cleanStr(group?.dimensions?.date);
    if (date) {
      const day = byDate.get(date) ?? { date, requests: 0, errors: 0 };
      day.requests += requests;
      day.errors += errors;
      byDate.set(date, day);
    }
  }

  const scripts = [...byScript.values()]
    .sort((a, b) => b.requests - a.requests || (a.scriptName < b.scriptName ? -1 : 1))
    .slice(0, MAX_WORKER_SCRIPTS)
    .map((script) => ({
      scriptName: script.scriptName,
      requests: script.requests,
      errors: script.errors,
      errorRate: script.requests > 0 ? round(script.errors / script.requests) : 0,
      subrequests: script.subrequests,
      cpuTimeP99Ms: script.cpuTimeP99Us === null ? null : round(script.cpuTimeP99Us / 1000, 100),
    }));

  const daily = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return {
    windowDays,
    totals: {
      requests: totalRequests,
      errors: totalErrors,
      errorRate: totalRequests > 0 ? round(totalErrors / totalRequests) : 0,
      subrequests: totalSubrequests,
    },
    scripts,
    daily,
  };
}

/**
 * Shape Cloudflare Pages projects REST payload into `{ totalProjects, projects }`.
 */
export function shapePages(input, { filterProjects } = {}) {
  const rawList = Array.isArray(input) ? input : Array.isArray(input?.result) ? input.result : [];
  const allowList = normalizeProjectList(filterProjects);
  const allowSet = allowList.length > 0 ? new Set(allowList.map((name) => name.toLowerCase())) : null;

  const mapped = rawList.map((project) => {
    const dep = project?.latest_deployment ?? project?.canonical_deployment ?? null;
    const latestDeployment = dep
      ? {
          id: dep.id ?? '',
          environment: dep.environment ?? null,
          status: dep.latest_stage?.status ?? dep.status ?? null,
          branch: dep.deployment_trigger?.metadata?.branch ?? null,
          commitHash: dep.deployment_trigger?.metadata?.commit_hash ?? null,
          createdAt: dep.created_on ?? null,
        }
      : null;

    return {
      name: project?.name ?? 'unknown',
      subdomain: project?.subdomain ?? null,
      productionBranch: project?.production_branch ?? null,
      latestDeployment,
    };
  });

  const filtered = allowSet
    ? mapped.filter((project) => allowSet.has(project.name.toLowerCase()))
    : mapped;

  const sorted = [...filtered].sort((a, b) => {
    const aTime = a.latestDeployment?.createdAt ? Date.parse(a.latestDeployment.createdAt) : -Infinity;
    const bTime = b.latestDeployment?.createdAt ? Date.parse(b.latestDeployment.createdAt) : -Infinity;
    if (bTime !== aTime) return bTime - aTime;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  return {
    totalProjects: filtered.length,
    projects: allowSet ? sorted : sorted.slice(0, MAX_PAGES_PROJECTS),
  };
}

/**
 * Fetch all configured Cloudflare sections in parallel.
 *
 * @param {object} config
 * @param {string} config.apiToken              required — Bearer API token
 * @param {string} [config.zoneId]              enables `traffic` and `waf`
 * @param {string} [config.accountId]           enables `workers` and `pages`
 * @param {string[]|string} [config.pagesProjects] optional Pages project allowlist
 * @param {string} [config.timeZone]            IANA time zone for traffic daily buckets
 */
export async function fetchCloudflare(config, { fetchImpl, now = () => new Date() } = {}) {
  const apiToken = cleanStr(config?.apiToken);
  const zoneId = cleanStr(config?.zoneId);
  const accountId = cleanStr(config?.accountId);

  if (!apiToken) {
    throw new Error('cloudflare: missing required config field(s): apiToken');
  }
  if (!zoneId && !accountId) {
    throw new Error('cloudflare: missing required config field(s): zoneId or accountId');
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  const stamp = now() ?? new Date();
  const timeZone = config?.timeZone ?? resolveTimeZone();
  const pagesProjects = normalizeProjectList(config?.pagesProjects);

  const tasks = [];

  if (zoneId) {
    const { startDate, endDate } = trailingPeriod(TRAFFIC_LOOKBACK_DAYS, stamp, timeZone);
    const yesterdayDate = shiftIsoDate(endDate, -1);

    tasks.push(
      postGraphql(
        'traffic',
        TRAFFIC_QUERY,
        { zoneTag: zoneId, startDate, endDate },
        { apiToken, fetchImpl: doFetch },
      ).then((res) => [
        'traffic',
        res.ok ? { ok: true, ...shapeTraffic(res.data, { todayDate: endDate, yesterdayDate }) } : res,
      ]),
    );

    const until = stamp.toISOString();
    const since = new Date(stamp.getTime() - WAF_LOOKBACK_HOURS * 60 * 60 * 1000).toISOString();

    tasks.push(
      postGraphql(
        'waf',
        WAF_QUERY,
        { zoneTag: zoneId, since, until },
        { apiToken, fetchImpl: doFetch },
      ).then((res) => [
        'waf',
        res.ok ? { ok: true, ...shapeWaf(res.data, { windowHours: WAF_LOOKBACK_HOURS }) } : res,
      ]),
    );
  }

  if (accountId) {
    const until = stamp.toISOString();
    const since = new Date(
      stamp.getTime() - WORKERS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    tasks.push(
      postGraphql(
        'workers',
        WORKERS_QUERY,
        { accountTag: accountId, since, until },
        { apiToken, fetchImpl: doFetch },
      ).then((res) => [
        'workers',
        res.ok
          ? { ok: true, ...shapeWorkers(res.data, { windowDays: WORKERS_LOOKBACK_DAYS }) }
          : res,
      ]),
    );

    tasks.push(
      getRest('pages', `/accounts/${encodeURIComponent(accountId)}/pages/projects`, {
        apiToken,
        fetchImpl: doFetch,
      }).then((res) => [
        'pages',
        res.ok ? { ok: true, ...shapePages(res.result, { filterProjects: pagesProjects }) } : res,
      ]),
    );
  }

  const entries = await Promise.all(tasks);
  const sections = Object.fromEntries(entries);

  const errors = {};
  for (const [key, section] of entries) {
    if (!section.ok) errors[key] = section.error;
  }

  const ok = entries.some(([, section]) => section.ok);

  return {
    ok,
    fetchedAt: stamp.toISOString(),
    sections,
    errors: Object.keys(errors).length > 0 ? errors : null,
  };
}

/**
 * Adapt a loaded app config into the flat shape the Cloudflare fetcher expects.
 * Reads credentials from the environment only.
 */
export function cloudflareConfigFromApp(appConfig, env = process.env) {
  const cfConfig = appConfig?.sources?.cloudflare?.config ?? {};
  const pagesProjects =
    env.CLOUDFLARE_PAGES_PROJECTS !== undefined
      ? normalizeProjectList(env.CLOUDFLARE_PAGES_PROJECTS)
      : normalizeProjectList(cfConfig.pagesProjects);

  const config = {
    apiToken: cleanStr(env.CLOUDFLARE_API_TOKEN),
    zoneId: cleanStr(env.CLOUDFLARE_ZONE_ID) ?? cfConfig.zoneId ?? null,
    accountId: cleanStr(env.CLOUDFLARE_ACCOUNT_ID) ?? cfConfig.accountId ?? null,
    pagesProjects,
  };

  const timeZone = appConfig?.timeZone ?? (env.TIMEZONE || env.TZ ? resolveTimeZone(env) : null);
  if (timeZone) config.timeZone = timeZone;
  return config;
}
