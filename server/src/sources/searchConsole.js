import { getAccessToken } from '../lib/google.js';
import {
  localIsoDate,
  monthStartIso,
  resolveTimeZone,
  shiftIsoDate,
  trailingPeriod,
} from '../lib/time.js';

/**
 * Google Search Console source.
 *
 * Queries the Search Analytics API for the last 28 days grouped by query and
 * by page, and validates the configured site against the account's site list.
 *
 * `fetchSearchConsole` never throws: every failure — missing credentials, an
 * unknown site, a non-2xx response — is returned as `{ ok: false, error }` so
 * the caller can persist a source error without a try/catch around the fetch.
 */

export const SOURCE_KEY = 'searchConsole';
export const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';

const API_BASE = 'https://searchconsole.googleapis.com/webmasters/v3';
const DEFAULT_LOOKBACK_DAYS = 28;

/** Dimensions returned per request. */
const QUERY_DIMENSIONS = ['query'];
const PAGE_DIMENSIONS = ['page'];
const DATE_DIMENSIONS = ['date'];
const ROW_LIMIT = 100;
const DAILY_LOOKBACK_DAYS = 7;

/** Metric keys carried through from the API response. */
const METRICS = ['clicks', 'impressions', 'ctr', 'position'];

/**
 * The trailing window to query. Search Console data lags a few days, so the
 * window ends today and starts `days - 1` days back (inclusive of both ends).
 */
export function periodFor(days = DEFAULT_LOOKBACK_DAYS, now = new Date(), timeZone = 'UTC') {
  return trailingPeriod(days, now, timeZone);
}

/** Search Console site identifiers are URLs; only path/query need escaping. */
function encodeSite(siteUrl) {
  return encodeURIComponent(siteUrl);
}

async function postJson(url, token, body, fetchImpl) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = parsed?.error?.message || text || `HTTP ${response.status}`;
    const error = new Error(detail);
    error.status = response.status;
    throw error;
  }

  return parsed ?? {};
}

async function getJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = parsed?.error?.message || text || `HTTP ${response.status}`;
    const error = new Error(detail);
    error.status = response.status;
    throw error;
  }

  return parsed ?? {};
}

/** Map API rows to plain metric objects, dropping the dimension label. */
function mapRows(rows) {
  return (rows || []).map((row) => {
    const entry = {};
    for (const metric of METRICS) {
      entry[metric] = row[metric] ?? null;
    }
    entry.keys = row.keys ?? [];
    return entry;
  });
}

/** Sum clicks and impressions, and weight ctr/position by impressions. */
export function sumTotals(rows) {
  let clicks = 0;
  let impressions = 0;
  let weightedCtr = 0;
  let weightedPosition = 0;

  for (const row of rows || []) {
    const rowImpressions = Number(row.impressions) || 0;
    clicks += Number(row.clicks) || 0;
    impressions += rowImpressions;
    weightedCtr += (Number(row.ctr) || 0) * rowImpressions;
    weightedPosition += (Number(row.position) || 0) * rowImpressions;
  }

  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? weightedCtr / impressions : 0,
    position: impressions > 0 ? weightedPosition / impressions : 0,
  };
}

/**
 * Shape `dimensions: ['date']` rows into a Today / Yesterday summary plus the
 * latest available days (Search Console data often lags 24–48h even with
 * `dataState: 'all'`, so `today` or `yesterday` may legitimately be null).
 */
export function shapeDaily(rows, now = new Date(), timeZone = 'UTC') {
  const todayDate = localIsoDate(now, timeZone);
  const yesterdayDate = shiftIsoDate(todayDate, -1);

  const normalized = (rows || [])
    .map((row) => ({
      date: row?.keys?.[0] ?? null,
      clicks: Number(row?.clicks ?? 0),
      impressions: Number(row?.impressions ?? 0),
      ctr: Number(row?.ctr ?? 0),
      position: Number(row?.position ?? 0),
    }))
    .filter((row) => typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const today = normalized.find((row) => row.date === todayDate) ?? null;
  const yesterday = normalized.find((row) => row.date === yesterdayDate) ?? null;
  const latest = normalized.length > 0 ? normalized[normalized.length - 1] : null;
  const previous = normalized.length > 1 ? normalized[normalized.length - 2] : null;

  return {
    todayDate,
    yesterdayDate,
    today,
    yesterday,
    latest,
    previous,
    rows: normalized,
  };
}

/**
 * Fetch the last 28 days of Search Console data for `siteUrl`, plus fresh
 * daily rows (`dataState: 'all'`) for Today vs. Yesterday.
 *
 * @returns {Promise<{ok: boolean, data: object|null, error: string|null}>}
 */
export async function fetchSearchConsole(
  siteUrl,
  { fetchImpl = fetch, days, now, timeZone } = {},
) {
  if (!siteUrl) {
    return { ok: false, data: null, error: 'Search Console site URL is not configured.' };
  }

  const stamp = now ?? new Date();
  const tz = timeZone ?? resolveTimeZone();
  const period = periodFor(days, stamp, tz);
  const dailyPeriod = periodFor(DAILY_LOOKBACK_DAYS, stamp, tz);
  const monthStart = monthStartIso(stamp, tz);
  const dailyStartDate = [period.startDate, dailyPeriod.startDate, monthStart].sort()[0];
  const dailySpanDays =
    Math.round((Date.parse(period.endDate) - Date.parse(dailyStartDate)) / 86400000) + 1;
  const dailyRowLimit = Math.max(31, dailySpanDays);

  try {
    const token = await getAccessToken(SCOPE, { fetchImpl });

    // Validate the configured site exists on the account before querying it;
    // a typo then reports a clear "unknown site" rather than an opaque 403.
    const sites = await getJson(`${API_BASE}/sites`, token, fetchImpl);
    const known = (sites.siteEntry || []).map((entry) => entry.siteUrl);
    if (known.length && !known.includes(siteUrl)) {
      return {
        ok: false,
        data: null,
        error: `Configured site "${siteUrl}" is not available to this service account.`,
      };
    }

    const queryBody = {
      startDate: period.startDate,
      endDate: period.endDate,
      dataState: 'all',
      rowLimit: ROW_LIMIT,
    };

    const byQuery = await postJson(
      `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`,
      token,
      { ...queryBody, dimensions: QUERY_DIMENSIONS },
      fetchImpl,
    );
    const byPage = await postJson(
      `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`,
      token,
      { ...queryBody, dimensions: PAGE_DIMENSIONS },
      fetchImpl,
    );
    const byDate = await postJson(
      `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`,
      token,
      {
        startDate: dailyStartDate,
        endDate: period.endDate,
        dimensions: DATE_DIMENSIONS,
        dataState: 'all',
        rowLimit: dailyRowLimit,
      },
      fetchImpl,
    );
    const daily = shapeDaily(byDate.rows, stamp, tz);
    // Compute 28d totals from site-wide daily rows rather than `byQuery.rows`:
    // GSC omits anonymized/long-tail queries from `dimensions: ['query']` and
    // caps them at `ROW_LIMIT`, which drastically undercounts site totals.
    const periodRows = daily.rows.filter(
      (row) => row.date >= period.startDate && row.date <= period.endDate,
    );
    const totals = sumTotals(periodRows);
    const mtdRows = daily.rows.filter((row) => row.date >= monthStart);
    const mtd = {
      startDate: monthStart,
      endDate: daily.todayDate,
      ...sumTotals(mtdRows),
    };
    const byYesterdayQuery = await postJson(
      `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`,
      token,
      {
        startDate: daily.yesterdayDate,
        endDate: daily.yesterdayDate,
        dimensions: QUERY_DIMENSIONS,
        dataState: 'all',
        rowLimit: 10,
      },
      fetchImpl,
    );
    const byTodayQuery = await postJson(
      `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`,
      token,
      {
        startDate: daily.todayDate,
        endDate: daily.todayDate,
        dimensions: QUERY_DIMENSIONS,
        dataState: 'all',
        rowLimit: 10,
      },
      fetchImpl,
    );

    return {
      ok: true,
      data: {
        queries: mapRows(byQuery.rows),
        todayQueries: mapRows(byTodayQuery.rows),
        yesterdayQueries: mapRows(byYesterdayQuery.rows),
        pages: mapRows(byPage.rows),
        totals,
        mtd,
        daily,
        period,
      },
      error: null,
    };
  } catch (error) {
    return { ok: false, data: null, error: error.message || String(error) };
  }
}