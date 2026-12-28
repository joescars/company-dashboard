/**
 * Cloudflare source: Edge HTTP/CDN traffic, WAF events, Web Analytics (RUM),
 * Workers invocations, and Pages deployments.
 *
 * Five independently optional sections driven by which identifiers are set:
 *   - `traffic`      (CLOUDFLARE_ZONE_ID)    — Zone GraphQL httpRequests1dGroups (28d)
 *   - `waf`          (CLOUDFLARE_ZONE_ID)    — Zone GraphQL firewallEventsAdaptiveGroups (24h)
 *   - `webAnalytics` (CLOUDFLARE_ACCOUNT_ID) — Account GraphQL rumPageloadEventsAdaptiveGroups (28d)
 *   - `workers`      (CLOUDFLARE_ACCOUNT_ID) — Account GraphQL workersInvocationsAdaptive (7d)
 *   - `pages`        (CLOUDFLARE_ACCOUNT_ID) — Account REST GET /pages/projects
 *
 * All requests authenticate with `Authorization: Bearer <token>`. Nothing here
 * throws for upstream HTTP, GraphQL, or network errors: each configured section
 * independently resolves to `{ ok: true, ... }` or `{ ok: false, error }`.
 * Unconfigured sections are omitted rather than marked errored.
 */

import {
  localRangeUtc,
  monthStartIso,
  resolveTimeZone,
  shiftIsoDate,
  trailingPeriod,
} from '../lib/time.js';

export const SOURCE_KEY = 'cloudflare';

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const REST_BASE = 'https://api.cloudflare.com/client/v4';

const TRAFFIC_LOOKBACK_DAYS = 28;
const WEB_ANALYTICS_LOOKBACK_DAYS = 28;
const WAF_LOOKBACK_HOURS = 24;
const WORKERS_LOOKBACK_DAYS = 7;
const MAX_WAF_SOURCES = 8;
const MAX_WAF_RULES = 10;
const MAX_WAF_ASNS = 8;
const MAX_WEB_ANALYTICS_REFERRERS = 10;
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
        orderBy: [count_DESC]
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        count
        dimensions { action source ruleId description }
      }
      topAsns: firewallEventsAdaptiveGroups(
        limit: 12
        orderBy: [count_DESC]
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        count
        dimensions { clientASNDescription clientCountryName action }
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

const WEB_ANALYTICS_QUERY_BY_HOSTS = `query AccountWebAnalyticsByHosts(
  $accountTag: string!
  $since: Time!
  $until: Time!
  $todaySince: Time!
  $todayUntil: Time!
  $yesterdaySince: Time!
  $yesterdayUntil: Time!
  $mtdSince: Time!
  $hosts: [string!]
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      daily: rumPageloadEventsAdaptiveGroups(
        limit: 35
        orderBy: [date_ASC]
        filter: { datetime_geq: $since, datetime_leq: $until, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
        dimensions { date }
      }
      todayTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $todaySince, datetime_leq: $todayUntil, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
      }
      yesterdayTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $yesterdaySince, datetime_leq: $yesterdayUntil, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
      }
      mtdTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $mtdSince, datetime_leq: $todayUntil, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
      }
      referrers: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $since, datetime_leq: $until, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      referrersToday: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $todaySince, datetime_leq: $todayUntil, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      referrersYesterday: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $yesterdaySince, datetime_leq: $yesterdayUntil, requestHost_in: $hosts }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
    }
  }
}`;

const WEB_ANALYTICS_QUERY_ALL = `query AccountWebAnalytics(
  $accountTag: string!
  $since: Time!
  $until: Time!
  $todaySince: Time!
  $todayUntil: Time!
  $yesterdaySince: Time!
  $yesterdayUntil: Time!
  $mtdSince: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      daily: rumPageloadEventsAdaptiveGroups(
        limit: 35
        orderBy: [date_ASC]
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        count
        sum { visits }
        dimensions { date }
      }
      todayTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $todaySince, datetime_leq: $todayUntil }
      ) {
        count
        sum { visits }
      }
      yesterdayTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $yesterdaySince, datetime_leq: $yesterdayUntil }
      ) {
        count
        sum { visits }
      }
      mtdTotals: rumPageloadEventsAdaptiveGroups(
        limit: 1
        filter: { datetime_geq: $mtdSince, datetime_leq: $todayUntil }
      ) {
        count
        sum { visits }
      }
      referrers: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $since, datetime_leq: $until }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      referrersToday: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $todaySince, datetime_leq: $todayUntil }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      referrersYesterday: rumPageloadEventsAdaptiveGroups(
        limit: 25
        orderBy: [sum_visits_DESC]
        filter: { datetime_geq: $yesterdaySince, datetime_leq: $yesterdayUntil }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
    }
  }
}`;

const WEB_ANALYTICS_GOOGLE_QUERY_BY_HOSTS = `query AccountWebAnalyticsGoogleByHosts(
  $accountTag: string!
  $todaySince: Time!
  $todayUntil: Time!
  $yesterdaySince: Time!
  $yesterdayUntil: Time!
  $mtdSince: Time!
  $hosts: [string!]
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      googleReferrersToday: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $todaySince
          datetime_leq: $todayUntil
          requestHost_in: $hosts
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      googleReferrersYesterday: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $yesterdaySince
          datetime_leq: $yesterdayUntil
          requestHost_in: $hosts
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      googleReferrersMtd: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $mtdSince
          datetime_leq: $todayUntil
          requestHost_in: $hosts
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
    }
  }
}`;

const WEB_ANALYTICS_GOOGLE_QUERY_ALL = `query AccountWebAnalyticsGoogle(
  $accountTag: string!
  $todaySince: Time!
  $todayUntil: Time!
  $yesterdaySince: Time!
  $yesterdayUntil: Time!
  $mtdSince: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      googleReferrersToday: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $todaySince
          datetime_leq: $todayUntil
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      googleReferrersYesterday: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $yesterdaySince
          datetime_leq: $yesterdayUntil
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
      }
      googleReferrersMtd: rumPageloadEventsAdaptiveGroups(
        limit: 100
        orderBy: [sum_visits_DESC]
        filter: {
          datetime_geq: $mtdSince
          datetime_leq: $todayUntil
          refererHost_like: "%google%"
        }
      ) {
        count
        sum { visits }
        dimensions { refererHost }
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

function hostFromUrl(value) {
  const cleaned = cleanStr(value);
  if (!cleaned) return null;
  try {
    return new URL(cleaned).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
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
 * `{ windowHours, totalEvents, byAction, bySource, byRule, topAsns }`.
 */
export function shapeWaf(input, { windowHours = WAF_LOOKBACK_HOURS } = {}) {
  const zone = Array.isArray(input) ? null : (input?.viewer?.zones?.[0] ?? null);
  const groups = Array.isArray(input)
    ? input
    : (zone?.firewallEventsAdaptiveGroups ?? []);
  const rawAsns = Array.isArray(zone?.topAsns) ? zone.topAsns : [];

  let totalEvents = 0;
  const actionCounts = new Map();
  const sourceCounts = new Map();
  const ruleCounts = new Map();

  for (const group of groups) {
    const count = num(group?.count) ?? 0;
    totalEvents += count;

    const action = cleanStr(group?.dimensions?.action) ?? 'unknown';
    actionCounts.set(action, (actionCounts.get(action) ?? 0) + count);

    const source = cleanStr(group?.dimensions?.source) ?? 'unknown';
    sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + count);

    const ruleId = cleanStr(group?.dimensions?.ruleId);
    const description = cleanStr(group?.dimensions?.description);
    if (ruleId || description) {
      const label = description ?? ruleId ?? source;
      const ruleKey = `${ruleId ?? label}::${action}`;
      const existing = ruleCounts.get(ruleKey) ?? {
        ruleId: ruleId ?? '',
        description: label,
        action,
        source,
        count: 0,
      };
      existing.count += count;
      ruleCounts.set(ruleKey, existing);
    }
  }

  const byAction = [...actionCounts.entries()]
    .map(([action, count]) => ({ action, count }))
    .sort((a, b) => b.count - a.count || (a.action < b.action ? -1 : 1));

  const bySource = [...sourceCounts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || (a.source < b.source ? -1 : 1))
    .slice(0, MAX_WAF_SOURCES);

  const byRule = [...ruleCounts.values()]
    .sort((a, b) => b.count - a.count || (a.description < b.description ? -1 : 1))
    .slice(0, MAX_WAF_RULES);

  const asnMap = new Map();
  for (const group of rawAsns) {
    const count = num(group?.count) ?? 0;
    if (count <= 0) continue;
    const asn = cleanStr(group?.dimensions?.clientASNDescription) ?? 'Unknown network';
    const country = cleanStr(group?.dimensions?.clientCountryName) ?? '—';
    const action = cleanStr(group?.dimensions?.action) ?? 'unknown';
    const key = `${asn}::${country}::${action}`;
    const existing = asnMap.get(key) ?? { asn, country, action, count: 0 };
    existing.count += count;
    asnMap.set(key, existing);
  }

  const topAsns = [...asnMap.values()]
    .sort((a, b) => b.count - a.count || (a.asn < b.asn ? -1 : 1))
    .slice(0, MAX_WAF_ASNS);

  return {
    windowHours,
    totalEvents,
    byAction,
    bySource,
    byRule,
    topAsns,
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

const GOOGLE_SEARCH_HOST_RE = /^(?:(?:www|m|search)\.)?google\.[a-z]{2,}(?:\.[a-z]{2})?$/;

/**
 * True when `host` is a Google Search referrer hostname (including regional
 * domains like `www.google.co.uk` and the Android Google Search app), while
 * excluding non-search Google properties like `mail.google.com` or `maps.google.com`.
 */
export function isGoogleSearchReferrerHost(host) {
  const cleaned = cleanStr(host)?.toLowerCase();
  if (!cleaned) return false;
  if (cleaned === 'com.google.android.googlequicksearchbox') return true;
  return GOOGLE_SEARCH_HOST_RE.test(cleaned);
}

function sumRumTotalsGroups(rawGroups) {
  let visits = 0;
  let pageViews = 0;
  for (const group of Array.isArray(rawGroups) ? rawGroups : []) {
    visits += num(group?.sum?.visits) ?? 0;
    pageViews += num(group?.count) ?? 0;
  }
  return { visits, pageViews };
}

function sumGoogleSearchReferrerGroups(rawGroups) {
  let visits = 0;
  let pageViews = 0;
  for (const group of Array.isArray(rawGroups) ? rawGroups : []) {
    const rawHost = cleanStr(group?.dimensions?.refererHost);
    if (!isGoogleSearchReferrerHost(rawHost)) continue;
    visits += num(group?.sum?.visits) ?? 0;
    pageViews += num(group?.count) ?? 0;
  }
  return { visits, pageViews };
}

function shapeReferrerGroups(rawGroups) {
  const byRef = new Map();
  for (const group of Array.isArray(rawGroups) ? rawGroups : []) {
    const visits = num(group?.sum?.visits) ?? 0;
    const pageViews = num(group?.count) ?? 0;
    if (visits <= 0) continue;
    const rawHost = cleanStr(group?.dimensions?.refererHost);
    const host = rawHost ?? '(direct)';
    const existing = byRef.get(host) ?? { host, visits: 0, pageViews: 0 };
    existing.visits += visits;
    existing.pageViews += pageViews;
    byRef.set(host, existing);
  }

  return [...byRef.values()]
    .sort((a, b) => b.visits - a.visits || b.pageViews - a.pageViews || (a.host < b.host ? -1 : 1))
    .slice(0, MAX_WEB_ANALYTICS_REFERRERS);
}

/**
 * Shape Cloudflare Web Analytics (RUM) daily, MTD, referrer, and Google Search
 * referral groups into a normalized payload.
 */
export function shapeWebAnalytics(
  input,
  { todayDate, yesterdayDate, monthStart = null, hosts = [], windowDays = WEB_ANALYTICS_LOOKBACK_DAYS } = {},
) {
  const account = input?.viewer?.accounts?.[0] ?? input ?? {};
  const rawDaily = Array.isArray(account?.daily) ? account.daily : [];

  const byDate = new Map();
  let totalVisits = 0;
  let totalPageViews = 0;

  for (const group of rawDaily) {
    const date = cleanStr(group?.dimensions?.date);
    if (!date) continue;
    const visits = num(group?.sum?.visits) ?? 0;
    const pageViews = num(group?.count) ?? 0;
    const existing = byDate.get(date) ?? { date, visits: 0, pageViews: 0 };
    existing.visits += visits;
    existing.pageViews += pageViews;
    byDate.set(date, existing);
    totalVisits += visits;
    totalPageViews += pageViews;
  }

  const daily = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const todayRow = todayDate ? byDate.get(todayDate) ?? null : null;
  const yesterdayRow = yesterdayDate ? byDate.get(yesterdayDate) ?? null : null;

  const today = Array.isArray(account?.todayTotals)
    ? sumRumTotalsGroups(account.todayTotals)
    : todayRow
      ? { visits: todayRow.visits, pageViews: todayRow.pageViews }
      : null;

  const yesterday = Array.isArray(account?.yesterdayTotals)
    ? sumRumTotalsGroups(account.yesterdayTotals)
    : yesterdayRow
      ? { visits: yesterdayRow.visits, pageViews: yesterdayRow.pageViews }
      : null;

  let mtd = null;
  if (Array.isArray(account?.mtdTotals)) {
    mtd = sumRumTotalsGroups(account.mtdTotals);
  } else if (monthStart && daily.length > 0) {
    const mtdDays = daily.filter((day) => day.date >= monthStart);
    if (mtdDays.length > 0) {
      mtd = {
        visits: mtdDays.reduce((sum, day) => sum + day.visits, 0),
        pageViews: mtdDays.reduce((sum, day) => sum + day.pageViews, 0),
      };
    }
  }

  const referrers = shapeReferrerGroups(account?.referrers);
  const todayReferrers = shapeReferrerGroups(account?.referrersToday);
  const yesterdayReferrers = shapeReferrerGroups(account?.referrersYesterday);

  const googleToday = Array.isArray(account?.googleReferrersToday)
    ? sumGoogleSearchReferrerGroups(account.googleReferrersToday)
    : Array.isArray(account?.referrersToday)
      ? sumGoogleSearchReferrerGroups(account.referrersToday)
      : null;
  const googleYesterday = Array.isArray(account?.googleReferrersYesterday)
    ? sumGoogleSearchReferrerGroups(account.googleReferrersYesterday)
    : Array.isArray(account?.referrersYesterday)
      ? sumGoogleSearchReferrerGroups(account.referrersYesterday)
      : null;
  const googleMtd = Array.isArray(account?.googleReferrersMtd)
    ? sumGoogleSearchReferrerGroups(account.googleReferrersMtd)
    : null;

  const googleSearch =
    googleToday || googleYesterday || googleMtd
      ? {
          today: googleToday,
          yesterday: googleYesterday,
          mtd: googleMtd,
        }
      : null;

  return {
    windowDays,
    hosts: [...hosts],
    todayDate: todayDate ?? null,
    yesterdayDate: yesterdayDate ?? null,
    mtdPeriod: monthStart && todayDate ? { startDate: monthStart, endDate: todayDate } : null,
    totals: {
      visits: totalVisits,
      pageViews: totalPageViews,
    },
    today,
    yesterday,
    mtd,
    googleSearch,
    daily,
    referrers,
    todayReferrers,
    yesterdayReferrers,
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
 * @param {string} config.apiToken                     required — Bearer API token
 * @param {string} [config.zoneId]                     enables `traffic` and `waf`
 * @param {string} [config.accountId]                  enables `webAnalytics`, `workers`, and `pages`
 * @param {string[]|string} [config.pagesProjects]     optional Pages project allowlist
 * @param {string[]|string} [config.webAnalyticsHosts] optional Web Analytics requestHost filter(s)
 * @param {string} [config.timeZone]                   IANA time zone for daily buckets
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
  const webAnalyticsHosts = normalizeProjectList(config?.webAnalyticsHosts).map((h) => h.toLowerCase());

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
    const { startDate: rumStartDate, endDate: rumEndDate } = trailingPeriod(
      WEB_ANALYTICS_LOOKBACK_DAYS,
      stamp,
      timeZone,
    );
    const rumYesterdayDate = shiftIsoDate(rumEndDate, -1);
    const rumMonthStart = monthStartIso(stamp, timeZone);
    const until = stamp.toISOString();
    const { since: rumSince } = localRangeUtc(rumStartDate, rumEndDate, timeZone);
    const { since: todaySince, until: todayEndOfDay } = localRangeUtc(
      rumEndDate,
      rumEndDate,
      timeZone,
    );
    const todayUntil =
      until >= todaySince && until < todayEndOfDay ? until : todayEndOfDay;
    const { since: yesterdaySince, until: yesterdayUntil } = localRangeUtc(
      rumYesterdayDate,
      rumYesterdayDate,
      timeZone,
    );
    const { since: mtdSince } = localRangeUtc(rumMonthStart, rumEndDate, timeZone);
    const rumQuery =
      webAnalyticsHosts.length > 0 ? WEB_ANALYTICS_QUERY_BY_HOSTS : WEB_ANALYTICS_QUERY_ALL;
    const rumGoogleQuery =
      webAnalyticsHosts.length > 0
        ? WEB_ANALYTICS_GOOGLE_QUERY_BY_HOSTS
        : WEB_ANALYTICS_GOOGLE_QUERY_ALL;
    const rumBaseVars = {
      accountTag: accountId,
      since: rumSince,
      until,
      todaySince,
      todayUntil,
      yesterdaySince,
      yesterdayUntil,
      mtdSince,
    };
    const rumVars =
      webAnalyticsHosts.length > 0
        ? { ...rumBaseVars, hosts: webAnalyticsHosts }
        : rumBaseVars;
    const rumGoogleBaseVars = {
      accountTag: accountId,
      todaySince,
      todayUntil,
      yesterdaySince,
      yesterdayUntil,
      mtdSince,
    };
    const rumGoogleVars =
      webAnalyticsHosts.length > 0
        ? { ...rumGoogleBaseVars, hosts: webAnalyticsHosts }
        : rumGoogleBaseVars;

    tasks.push(
      Promise.all([
        postGraphql('webAnalytics', rumQuery, rumVars, { apiToken, fetchImpl: doFetch }),
        postGraphql('webAnalyticsGoogle', rumGoogleQuery, rumGoogleVars, {
          apiToken,
          fetchImpl: doFetch,
        }),
      ]).then(([coreRes, googleRes]) => {
        if (!coreRes.ok) return ['webAnalytics', coreRes];
        const coreAccount = coreRes.data?.viewer?.accounts?.[0] ?? {};
        const googleAccount = googleRes.ok ? (googleRes.data?.viewer?.accounts?.[0] ?? {}) : {};
        return [
          'webAnalytics',
          {
            ok: true,
            ...shapeWebAnalytics(
              { ...coreAccount, ...googleAccount },
              {
                todayDate: rumEndDate,
                yesterdayDate: rumYesterdayDate,
                monthStart: rumMonthStart,
                hosts: webAnalyticsHosts,
                windowDays: WEB_ANALYTICS_LOOKBACK_DAYS,
              },
            ),
          },
        ];
      }),
    );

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

  const explicitHosts =
    env.CLOUDFLARE_WEB_ANALYTICS_HOST !== undefined
      ? normalizeProjectList(env.CLOUDFLARE_WEB_ANALYTICS_HOST)
      : normalizeProjectList(cfConfig.webAnalyticsHosts);
  const fallbackHost = hostFromUrl(appConfig?.siteUrl ?? env.COMPANY_SITE_URL);
  const webAnalyticsHosts =
    explicitHosts.length > 0 ? explicitHosts : fallbackHost ? [fallbackHost] : [];

  const config = {
    apiToken: cleanStr(env.CLOUDFLARE_API_TOKEN),
    zoneId: cleanStr(env.CLOUDFLARE_ZONE_ID) ?? cfConfig.zoneId ?? null,
    accountId: cleanStr(env.CLOUDFLARE_ACCOUNT_ID) ?? cfConfig.accountId ?? null,
    pagesProjects,
    webAnalyticsHosts,
  };

  const timeZone = appConfig?.timeZone ?? (env.TIMEZONE || env.TZ ? resolveTimeZone(env) : null);
  if (timeZone) config.timeZone = timeZone;
  return config;
}
