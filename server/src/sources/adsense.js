import { getAccessToken, getOAuthAccessToken } from '../lib/google.js';
import { monthStartIso, resolveTimeZone, shiftIsoDate, trailingPeriod } from '../lib/time.js';

/**
 * Google AdSense source: 30-day estimated earnings, page views and audience.
 *
 * One report request against the AdSense Management API v2:
 *
 *   GET https://adsense.googleapis.com/v2/accounts/{accountId}/reports:generate
 *       ?dimensions[]=DATE
 *       &metrics[]=ESTIMATED_EARNINGS,PAGE_VIEWS,IMPRESSIONS,CLICKS,PAGE_VIEWS_RPM
 *       &startDate.year=&startDate.month=&startDate.day=
 *       &endDate.year=&endDate.month=&endDate.day=
 *
 * Metric names confirmed against the AdSense v2 `Metric` enum
 * (developers.google.com/adsense/management/reference/rest/v2/Metric):
 * ESTIMATED_EARNINGS, PAGE_VIEWS, IMPRESSIONS, CLICKS, PAGE_VIEWS_RPM all exist.
 *
 * We pass an explicit `startDate`/`endDate` pair (the `Date {year, month, day}`
 * object form) rather than `dateRange=LAST_30_DAYS`: the explicit form is
 * unambiguous about the inclusive window, matches what `periodFor` reports
 * back, and avoids relying on the server's interpretation of a named range.
 *
 * Unlike Search Console, this source never throws for an upstream error —
 * missing credentials, a non-2xx response, an unparseable body are all
 * returned as `{ ok: false, error }` on the failing section so the caller can
 * persist a source error without a try/catch around the fetch.
 */

export const SOURCE_KEY = 'adsense';
export const SCOPE = 'https://www.googleapis.com/auth/adsense.readonly';

const API_BASE = 'https://adsense.googleapis.com/v2';
const DEFAULT_LOOKBACK_DAYS = 30;

/** Report dimensions requested — one row per calendar date. */
const DIMENSIONS = ['DATE'];

/**
 * Metrics requested, in the order the AdSense v2 reports API documents them.
 * We map cells back to fields BY HEADER NAME, never by position, so this order
 * only affects the request, not how the response is decoded.
 */
const METRICS = [
  'ESTIMATED_EARNINGS',
  'PAGE_VIEWS',
  'IMPRESSIONS',
  'CLICKS',
  'PAGE_VIEWS_RPM',
  'PAGE_VIEWS_CTR',
  'IMPRESSIONS_CTR',
  'ACTIVE_VIEW_VIEWABILITY',
  'AD_REQUESTS_COVERAGE',
];

/** Trailing window for the Ad Format x Platform breakdown. */
const FORMAT_LOOKBACK_DAYS = 7;

/** Dimensions and metrics for the Ad Format x Platform report. */
const FORMAT_DIMENSIONS = ['PLATFORM_TYPE_NAME', 'AD_FORMAT_NAME'];
const FORMAT_METRICS = [
  'ESTIMATED_EARNINGS',
  'IMPRESSIONS',
  'CLICKS',
  'IMPRESSIONS_CTR',
  'IMPRESSIONS_RPM',
  'ACTIVE_VIEW_VIEWABILITY',
];
const FORMAT_ORDER_BY = '-ESTIMATED_EARNINGS';

/** Health signal thresholds. */
const CTR_SPIKE_MULTIPLIER = 2.0;
const CTR_SPIKE_MIN = 0.03;
const CTR_TODAY_MIN_IMPRESSIONS = 500;
const VIEWABILITY_MIN = 0.35;
const VIEWABILITY_MAX_DROP = 0.15;
const COVERAGE_MIN = 0.65;

/** Earnings arrive in micros (1e6 units of the account currency). */
const MICROS_PER_UNIT = 1e6;

/**
 * The trailing window to report on. Unlike Search Console the AdSense data is
 * available for the full reporting window, so we include `days` calendar days
 * ending today (inclusive of both ends), matching the LAST_30_DAYS default.
 */
export function periodFor(days = DEFAULT_LOOKBACK_DAYS, now = new Date(), timeZone = 'UTC') {
  return trailingPeriod(days, now, timeZone);
}

/** Alias matching the task's required export name; mirrors `periodFor`. */
export function paymentDateFor(days = DEFAULT_LOOKBACK_DAYS, now = new Date(), timeZone = 'UTC') {
  return periodFor(days, now, timeZone);
}

/**
 * Normalize an account id to the bare `pub-…` form. Accepts the id with or
 * without an `accounts/` prefix and strips the prefix when present.
 */
export function normalizeAccountId(accountId) {
  const value = String(accountId ?? '').trim();
  return value.startsWith('accounts/') ? value.slice('accounts/'.length) : value;
}

/** `{year, month, day}` object from an ISO `YYYY-MM-DD` string. */
function dateObject(iso) {
  const [year, month, day] = iso.split('-').map((part) => Number(part));
  return { year, month, day };
}

/**
 * Turn a `headers[]` array into a name -> index map. The AdSense API documents
 * headers as `{ name, type, currencyCode? }`; we key on the name so a row can
 * be decoded regardless of the order the server returns columns in.
 */
function headerIndex(headers) {
  const index = new Map();
  (Array.isArray(headers) ? headers : []).forEach((header, position) => {
    const name = header?.name;
    if (name) index.set(name, position);
  });
  return index;
}

/** A currency header's ISO-4217 code, from whichever column carries it. */
function currencyFromHeaders(headers) {
  const list = Array.isArray(headers) ? headers : [];
  const preferred = list.find(
    (entry) => entry?.name === 'ESTIMATED_EARNINGS' && entry?.currencyCode,
  );
  if (preferred?.currencyCode) return preferred.currencyCode;
  const fallback = list.find((entry) => entry?.currencyCode);
  return fallback?.currencyCode ?? null;
}

/**
 * Weighted average of `field` across rows using `weightField` as weight.
 * Falls back to the unweighted mean of non-null `field` values when total
 * positive weight is 0 (e.g. a zero-impression day reporting coverage).
 * Returns null when no row carries a finite numeric `field`.
 */
function weightedAverage(rows, field, weightField) {
  let weightedSum = 0;
  let totalWeight = 0;
  let plainSum = 0;
  let plainCount = 0;

  for (const row of rows) {
    const value = num(row?.[field]);
    if (value === null) continue;
    plainSum += value;
    plainCount += 1;
    const weight = num(row?.[weightField]);
    if (weight !== null && weight > 0) {
      weightedSum += value * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight > 0) return round(weightedSum / totalWeight);
  if (plainCount > 0) return round(plainSum / plainCount);
  return null;
}

/** Roll up aggregate metrics from a set of decoded daily rows. */
function rollupDailyMetrics(rows) {
  let earningsTotal = 0;
  let pageViews = 0;
  let impressions = 0;
  let clicks = 0;

  for (const row of rows) {
    earningsTotal += row.estimatedEarnings ?? 0;
    pageViews += row.pageViews ?? 0;
    impressions += row.impressions ?? 0;
    clicks += row.clicks ?? 0;
  }

  const estimatedEarnings = round(earningsTotal);
  const rpm =
    pageViews > 0 && Number.isFinite(estimatedEarnings)
      ? round((estimatedEarnings / pageViews) * 1000)
      : null;
  const pageViewsCtr =
    pageViews > 0
      ? round(clicks / pageViews)
      : weightedAverage(rows, 'pageViewsCtr', 'pageViews');
  const impressionsCtr =
    impressions > 0
      ? round(clicks / impressions)
      : weightedAverage(rows, 'impressionsCtr', 'impressions');
  const viewability = weightedAverage(rows, 'viewability', 'impressions');
  const coverage = weightedAverage(rows, 'coverage', 'pageViews');

  return {
    estimatedEarnings,
    pageViews,
    impressions,
    clicks,
    rpm,
    pageViewsCtr,
    impressionsCtr,
    viewability,
    coverage,
  };
}

/**
 * Read one raw row (positional) into a name-keyed map using the header index.
 *
 * The API returns each row as `{ cells: [{ value }] }`. A bare array of cells
 * (as some client libraries and fixtures produce) is also accepted so the
 * decoder is not coupled to one serialization.
 */
function decodeRow(row, index) {
  const cells = Array.isArray(row) ? row : (row?.cells ?? []);
  const valueAt = (position) =>
    position === undefined ? undefined : (cells[position]?.value ?? cells[position]);
  const pick = (name) => valueAt(index.get(name));

  return {
    date: pick('DATE') ?? null,
    estimatedEarnings: num(pick('ESTIMATED_EARNINGS')),
    pageViews: num(pick('PAGE_VIEWS')),
    impressions: num(pick('IMPRESSIONS')),
    clicks: num(pick('CLICKS')),
    rpm: num(pick('PAGE_VIEWS_RPM')),
    pageViewsCtr: num(pick('PAGE_VIEWS_CTR')),
    impressionsCtr: num(pick('IMPRESSIONS_CTR')),
    viewability: num(pick('ACTIVE_VIEW_VIEWABILITY')),
    coverage: num(pick('AD_REQUESTS_COVERAGE')),
  };
}

/**
 * Reduce a `reports:generate` `ReportResult` into a per-day series plus the
 * 30-day totals. Rows are decoded by header name; a missing or empty `rows`
 * array is a legitimate empty result (zeros), not an error.
 *
 * AdSense Management API v2 returns `METRIC_CURRENCY` values directly in
 * account currency units (e.g. `"8.27"` USD, not micros).
 */
export function shapeReport(report, { days = DEFAULT_LOOKBACK_DAYS } = {}) {
  const headers = report?.headers ?? [];
  const index = headerIndex(headers);
  const currency = currencyFromHeaders(headers) ?? report?.currencyCode ?? null;

  const rawRows = Array.isArray(report?.rows) ? report.rows : [];
  const decoded = rawRows.map((row) => decodeRow(row, index));

  const daily = decoded
    .map((row) => ({
      date: row.date,
      estimatedEarnings: round(row.estimatedEarnings),
      pageViews: row.pageViews,
      impressions: row.impressions,
      clicks: row.clicks,
      rpm: round(row.rpm),
      pageViewsCtr: round(row.pageViewsCtr),
      impressionsCtr: round(row.impressionsCtr),
      viewability: round(row.viewability),
      coverage: round(row.coverage),
    }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return {
    windowDays: days,
    currency,
    summary: rollupDailyMetrics(daily),
    daily,
  };
}

/**
 * Reduce a `PLATFORM_TYPE_NAME` × `AD_FORMAT_NAME` `ReportResult` into a
 * sorted breakdown with each row's share of total earnings.
 */
export function shapeFormatReport(report, { days = FORMAT_LOOKBACK_DAYS } = {}) {
  const headers = report?.headers ?? [];
  const index = headerIndex(headers);
  const currency = currencyFromHeaders(headers) ?? report?.currencyCode ?? null;
  const rawRows = Array.isArray(report?.rows) ? report.rows : [];

  let earningsSum = 0;
  const parsed = rawRows.map((row) => {
    const cells = Array.isArray(row) ? row : (row?.cells ?? []);
    const valueAt = (position) =>
      position === undefined ? undefined : (cells[position]?.value ?? cells[position]);
    const pick = (name) => valueAt(index.get(name));
    const estimatedEarnings = num(pick('ESTIMATED_EARNINGS'));
    earningsSum += estimatedEarnings ?? 0;

    return {
      platform: pick('PLATFORM_TYPE_NAME') ?? null,
      format: pick('AD_FORMAT_NAME') ?? null,
      estimatedEarnings: round(estimatedEarnings),
      impressions: num(pick('IMPRESSIONS')),
      clicks: num(pick('CLICKS')),
      impressionsCtr: round(num(pick('IMPRESSIONS_CTR'))),
      impressionsRpm: round(num(pick('IMPRESSIONS_RPM'))),
      viewability: round(num(pick('ACTIVE_VIEW_VIEWABILITY'))),
    };
  });

  const totalEarnings = round(earningsSum);
  const rows = parsed
    .map((row) => ({
      platform: row.platform,
      format: row.format,
      estimatedEarnings: row.estimatedEarnings,
      shareRatio:
        totalEarnings > 0 && row.estimatedEarnings !== null
          ? round(row.estimatedEarnings / totalEarnings)
          : null,
      impressions: row.impressions,
      clicks: row.clicks,
      impressionsCtr: row.impressionsCtr,
      impressionsRpm: row.impressionsRpm,
      viewability: row.viewability,
    }))
    .sort((a, b) => {
      const aVal = a.estimatedEarnings ?? -Infinity;
      const bVal = b.estimatedEarnings ?? -Infinity;
      if (aVal !== bVal) return bVal - aVal;
      return String(a.format ?? '').localeCompare(String(b.format ?? ''));
    });

  return {
    windowDays: days,
    currency,
    totalEarnings,
    rows,
  };
}

/**
 * Compute deterministic health / anomaly signals from a daily AdSense series.
 *
 * Baseline is computed from trailing prior days strictly excluding today and
 * yesterday so a sudden anomaly does not dilute its own baseline.
 */
export function computeHealthSignals(dailyRows, { todayDate, yesterdayDate } = {}) {
  const rows = (Array.isArray(dailyRows) ? dailyRows : [])
    .filter((row) => row && typeof row.date === 'string' && row.date.length > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  if (rows.length === 0) {
    return {
      ok: true,
      alerts: [],
      baseline: {
        pageViewsCtr: null,
        impressionsCtr: null,
        viewability: null,
        coverage: null,
      },
    };
  }

  let todayRow = null;
  let latestComplete = null;
  let baselineRows = [];

  if (todayDate) {
    const resolvedYesterday = yesterdayDate ?? shiftIsoDate(todayDate, -1);
    todayRow = rows.find((row) => row.date === todayDate) ?? null;
    latestComplete =
      rows.find((row) => row.date === resolvedYesterday) ??
      rows.filter((row) => row.date < todayDate).at(-1) ??
      null;
    baselineRows = rows.filter((row) => row.date < resolvedYesterday);
  } else if (rows.length >= 3) {
    todayRow = rows[rows.length - 1];
    latestComplete = rows[rows.length - 2];
    baselineRows = rows.slice(0, -2);
  } else if (rows.length === 2) {
    todayRow = rows[1];
    latestComplete = rows[0];
    baselineRows = [];
  } else {
    todayRow = rows[0];
    latestComplete = rows[0];
    baselineRows = [];
  }

  const baselineRollup = rollupDailyMetrics(baselineRows);
  const baseline = {
    pageViewsCtr: baselineRollup.pageViewsCtr,
    impressionsCtr: baselineRollup.impressionsCtr,
    viewability: baselineRollup.viewability,
    coverage: baselineRollup.coverage,
  };

  const alerts = [];

  // 1. CTR spike: check today when impressions >= 500, otherwise latest complete day.
  const ctrTarget =
    todayRow && (num(todayRow.impressions) ?? 0) >= CTR_TODAY_MIN_IMPRESSIONS
      ? todayRow
      : latestComplete;
  const targetCtr =
    num(ctrTarget?.pageViewsCtr) ??
    ((num(ctrTarget?.pageViews) ?? 0) > 0 && num(ctrTarget?.clicks) !== null
      ? round(num(ctrTarget.clicks) / num(ctrTarget.pageViews))
      : null);

  if (
    targetCtr !== null &&
    baseline.pageViewsCtr !== null &&
    baseline.pageViewsCtr > 0 &&
    targetCtr >= CTR_SPIKE_MULTIPLIER * baseline.pageViewsCtr &&
    targetCtr >= CTR_SPIKE_MIN
  ) {
    const ratio = (targetCtr / baseline.pageViewsCtr).toFixed(1);
    alerts.push({
      code: 'ctrSpike',
      severity: 'warn',
      label: 'CTR spike',
      detail: `Page CTR ${(targetCtr * 100).toFixed(2)}% on ${ctrTarget.date} vs ${(baseline.pageViewsCtr * 100).toFixed(2)}% baseline (${ratio}×)`,
    });
  }

  // 2. Low viewability: < 35% floor or > 15pp drop below baseline on latest complete day.
  const latestViewability = num(latestComplete?.viewability);
  if (latestViewability !== null) {
    const belowFloor = latestViewability < VIEWABILITY_MIN;
    const drop =
      baseline.viewability !== null ? baseline.viewability - latestViewability : null;
    const sharpDrop = drop !== null && drop > VIEWABILITY_MAX_DROP;

    if (belowFloor || sharpDrop) {
      const detail = belowFloor
        ? `Viewability ${(latestViewability * 100).toFixed(1)}% on ${latestComplete.date} is below 35% floor`
        : `Viewability ${(latestViewability * 100).toFixed(1)}% on ${latestComplete.date} dropped ${(drop * 100).toFixed(1)} pp from ${(baseline.viewability * 100).toFixed(1)}% baseline`;
      alerts.push({
        code: 'lowViewability',
        severity: 'warn',
        label: 'Low viewability',
        detail,
      });
    }
  }

  // 3. Low coverage: < 65% floor on latest complete day.
  const latestCoverage = num(latestComplete?.coverage);
  if (latestCoverage !== null && latestCoverage < COVERAGE_MIN) {
    alerts.push({
      code: 'lowCoverage',
      severity: 'warn',
      label: 'Low coverage',
      detail: `Coverage ${(latestCoverage * 100).toFixed(1)}% on ${latestComplete.date} is below 65% floor`,
    });
  }

  return {
    ok: true,
    alerts,
    baseline,
  };
}

/** Micros (1e6 units) -> currency units, rounded to 6 dp; null stays null. */
function microsToUnits(micros) {
  if (micros === null || micros === undefined || !Number.isFinite(micros)) return null;
  return round(micros / MICROS_PER_UNIT);
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  return Math.round((Number(value) + Number.EPSILON) * 1e6) / 1e6;
}

/** Append repeated query params (`dimensions[]=DATE`) in order. */
function appendList(params, key, values) {
  for (const value of values) params.append(key, value);
}

function buildReportUrl(
  accountId,
  period,
  { dimensions = DIMENSIONS, metrics = METRICS, orderBy } = {},
) {
  const params = new URLSearchParams();
  appendList(params, 'dimensions', dimensions);
  appendList(params, 'metrics', metrics);

  const start = dateObject(period.startDate);
  const end = dateObject(period.endDate);
  params.append('startDate.year', String(start.year));
  params.append('startDate.month', String(start.month));
  params.append('startDate.day', String(start.day));
  params.append('endDate.year', String(end.year));
  params.append('endDate.month', String(end.month));
  params.append('endDate.day', String(end.day));
  params.append('reportingTimeZone', 'ACCOUNT_TIME_ZONE');
  if (orderBy) params.append('orderBy', orderBy);

  return `${API_BASE}/accounts/${encodeURIComponent(accountId)}/reports:generate?${params.toString()}`;
}

/** A short upstream error detail, without leaking the request body. */
function errorDetail(parsed, text, status) {
  return parsed?.error?.message || text || `HTTP ${status}`;
}

/**
 * Fetch one report section. Returns `{ ok: true, report }` on success or
 * `{ ok: false, error }` on any failure — never throws for an upstream error.
 */
async function getReport({ accountId, token, period, fetchImpl, dimensions, metrics, orderBy }) {
  let response;
  try {
    response = await fetchImpl(
      buildReportUrl(accountId, period, { dimensions, metrics, orderBy }),
      {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      },
    );
  } catch (error) {
    return { ok: false, error: `adsense request failed: ${error.message}` };
  }

  if (!response || !response.ok) {
    let detail = '';
    try {
      detail = ` (${String(errorDetail(await response.json(), '', response?.status)).slice(0, 200)})`;
    } catch {
      detail = '';
    }
    return { ok: false, error: `adsense request failed with HTTP ${response?.status}${detail}` };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: 'adsense response was not valid JSON' };
  }

  return { ok: true, report: payload ?? {} };
}

/**
 * Fetch the AdSense source for `accountId`.
 *
 * @param {object} config
 * @param {string} config.accountId  required — `pub-…` (with/without prefix)
 * @returns {Promise<{ok:boolean, fetchedAt:string, period:object,
 *                    sections:{summary:object, daily:object}}>}
 */
export async function fetchAdSense(
  config,
  { fetchImpl, now = () => new Date(), days = DEFAULT_LOOKBACK_DAYS, tokenFn } = {},
) {
  if (!config?.accountId) {
    throw new Error('adsense: missing required config field(s): accountId');
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  const accountId = normalizeAccountId(config.accountId);
  const stamp = now() ?? new Date();
  const timeZone = config.timeZone ?? resolveTimeZone();
  const period = periodFor(days, stamp, timeZone);

  const getToken =
    tokenFn ??
    ((scope, options) => {
      if (config.refreshToken) {
        return getOAuthAccessToken(
          {
            clientId: config.clientId,
            clientSecret: config.clientSecret,
            refreshToken: config.refreshToken,
          },
          options,
        );
      }
      return getAccessToken(scope, options);
    });

  const sections = {};
  let token;
  try {
    token = await getToken(SCOPE, { fetchImpl: doFetch, now: stamp.getTime?.() });
  } catch (error) {
    const failure = { ok: false, error: error.message || String(error) };
    sections.summary = failure;
    sections.daily = failure;
    return { ok: false, fetchedAt: stamp.toISOString(), period, sections };
  }

  const formatPeriod = trailingPeriod(FORMAT_LOOKBACK_DAYS, stamp, timeZone);

  const [reportResult, formatsResult] = await Promise.all([
    getReport({ accountId, token, period, fetchImpl: doFetch }),
    getReport({
      accountId,
      token,
      period: formatPeriod,
      fetchImpl: doFetch,
      dimensions: FORMAT_DIMENSIONS,
      metrics: FORMAT_METRICS,
      orderBy: FORMAT_ORDER_BY,
    }),
  ]);

  if (!reportResult.ok) {
    // summary/daily/mtd/health derive from the daily report; a failure fails them.
    sections.summary = { ok: false, error: reportResult.error };
    sections.daily = { ok: false, error: reportResult.error };
    sections.formats = formatsResult.ok
      ? { ok: true, ...shapeFormatReport(formatsResult.report, { days: FORMAT_LOOKBACK_DAYS }) }
      : { ok: false, error: formatsResult.error };
    return { ok: false, fetchedAt: stamp.toISOString(), period, sections };
  }

  const shaped = shapeReport(reportResult.report, { days });
  const todayDate = period.endDate;
  const yesterdayDate = shiftIsoDate(todayDate, -1);
  const monthStart = monthStartIso(stamp, timeZone);
  const mtdRows = shaped.daily.filter((row) => typeof row.date === 'string' && row.date >= monthStart);
  const mtdRollup = rollupDailyMetrics(mtdRows);

  const today = shaped.daily.find((row) => row.date === todayDate) ?? null;
  const yesterday = shaped.daily.find((row) => row.date === yesterdayDate) ?? null;

  sections.summary = {
    ok: true,
    currency: shaped.currency,
    ...shaped.summary,
  };
  sections.mtd = {
    ok: true,
    currency: shaped.currency,
    startDate: monthStart,
    endDate: todayDate,
    ...mtdRollup,
  };
  sections.daily = {
    ok: true,
    currency: shaped.currency,
    todayDate,
    yesterdayDate,
    today,
    yesterday,
    rows: shaped.daily,
  };
  sections.formats = formatsResult.ok
    ? { ok: true, ...shapeFormatReport(formatsResult.report, { days: FORMAT_LOOKBACK_DAYS }) }
    : { ok: false, error: formatsResult.error };
  sections.health = computeHealthSignals(shaped.daily, { todayDate, yesterdayDate });

  // The whole source is ok if summary/daily succeeded (formats is non-fatal).
  const ok = Boolean(sections.summary?.ok || sections.daily?.ok);

  return { ok, fetchedAt: stamp.toISOString(), period, sections };
}

/**
 * Adapt a loaded app config into the flat shape the fetcher expects. The
 * account id is read from the environment first, then the mounted config.
 */
export function adsenseConfigFromApp(appConfig, env = process.env) {
  const config = {
    accountId:
      env.ADSENSE_ACCOUNT_ID ?? appConfig?.sources?.adsense?.config?.accountId ?? null,
  };
  const timeZone = appConfig?.timeZone ?? (env.TIMEZONE || env.TZ ? resolveTimeZone(env) : null);
  if (timeZone) config.timeZone = timeZone;
  if (env.ADSENSE_REFRESH_TOKEN) {
    config.refreshToken = env.ADSENSE_REFRESH_TOKEN;
    config.clientId = env.ADSENSE_CLIENT_ID ?? env.GOOGLE_CLIENT_ID ?? null;
    config.clientSecret = env.ADSENSE_CLIENT_SECRET ?? env.GOOGLE_CLIENT_SECRET ?? null;
  }
  return config;
}