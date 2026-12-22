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

/* --------------------- Deep keyword explorer queries --------------------- */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_KEYWORD_ROW_LIMIT = 25000;
const DEFAULT_KEYWORD_ROW_LIMIT = 1000;
const MAX_LOOKBACK_DAYS = 485; // ~16 months (GSC API retention limit)

const ALLOWED_SEARCH_TYPES = new Set(['web', 'image', 'video', 'news', 'discover', 'googleNews']);
const ALLOWED_DEVICES = new Set(['DESKTOP', 'MOBILE', 'TABLET']);
const ALLOWED_QUERY_OPERATORS = new Set([
  'contains',
  'equals',
  'notContains',
  'includingRegex',
  'excludingRegex',
]);

/**
 * Resolve a valid date range (either explicit start/end or trailing `days`)
 * and its equal-length immediately preceding comparison period.
 */
export function resolveKeywordPeriod({
  preset,
  startDate,
  endDate,
  days = DEFAULT_LOOKBACK_DAYS,
  now = new Date(),
  timeZone = 'UTC',
} = {}) {
  let start;
  let end;

  if (preset === 'yesterday') {
    const yesterday = shiftIsoDate(localIsoDate(now, timeZone), -1);
    start = yesterday;
    end = yesterday;
  } else if (startDate || endDate) {
    if (!ISO_DATE_RE.test(String(startDate ?? '')) || !ISO_DATE_RE.test(String(endDate ?? ''))) {
      throw new Error('startDate and endDate must both be YYYY-MM-DD dates.');
    }
    if (startDate > endDate) {
      throw new Error('startDate must be on or before endDate.');
    }
    start = startDate;
    end = endDate;
  } else {
    const parsedDays = Math.min(
      MAX_LOOKBACK_DAYS,
      Math.max(1, Math.round(Number(days) || DEFAULT_LOOKBACK_DAYS)),
    );
    const trailing = trailingPeriod(parsedDays, now, timeZone);
    start = trailing.startDate;
    end = trailing.endDate;
  }

  const spanDays = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
  if (!Number.isFinite(spanDays) || spanDays < 1 || spanDays > MAX_LOOKBACK_DAYS + 15) {
    throw new Error(`Date range cannot exceed ${MAX_LOOKBACK_DAYS} days.`);
  }

  const prevEnd = shiftIsoDate(start, -1);
  const prevStart = shiftIsoDate(prevEnd, -(spanDays - 1));

  return {
    period: { startDate: start, endDate: end },
    previousPeriod: { startDate: prevStart, endDate: prevEnd },
    spanDays,
  };
}

/** Build GSC `dimensionFilterGroups` from optional explorer filter params. */
export function buildDimensionFilterGroups({
  queryFilter,
  queryOperator = 'contains',
  exactQuery,
  pageFilter,
  device,
  country,
} = {}) {
  const filters = [];

  if (exactQuery) {
    filters.push({
      dimension: 'query',
      operator: 'equals',
      expression: String(exactQuery),
    });
  } else if (queryFilter && String(queryFilter).trim()) {
    const operator = ALLOWED_QUERY_OPERATORS.has(queryOperator) ? queryOperator : 'contains';
    filters.push({
      dimension: 'query',
      operator,
      expression: String(queryFilter).trim(),
    });
  }

  if (pageFilter && String(pageFilter).trim()) {
    filters.push({
      dimension: 'page',
      operator: 'contains',
      expression: String(pageFilter).trim(),
    });
  }

  if (device) {
    const normalized = String(device).trim().toUpperCase();
    if (ALLOWED_DEVICES.has(normalized)) {
      filters.push({
        dimension: 'device',
        operator: 'equals',
        expression: normalized,
      });
    }
  }

  if (country && /^[a-zA-Z]{3}$/.test(String(country).trim())) {
    filters.push({
      dimension: 'country',
      operator: 'equals',
      expression: String(country).trim().toLowerCase(),
    });
  }

  return filters.length > 0 ? [{ groupType: 'and', filters }] : undefined;
}

/** Normalize `dimensions: ['date']` rows into sorted daily metric points. */
function normalizeDateRows(rows) {
  return (rows || [])
    .map((row) => ({
      date: row?.keys?.[0] ?? null,
      clicks: Number(row?.clicks ?? 0),
      impressions: Number(row?.impressions ?? 0),
      ctr: Number(row?.ctr ?? 0),
      position: Number(row?.position ?? 0),
    }))
    .filter((row) => typeof row.date === 'string' && ISO_DATE_RE.test(row.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Merge current-period query rows with optional previous-period query rows so
 * every keyword carries period-over-period deltas.
 */
export function mergeKeywordComparison(currentRows, previousRows = null) {
  const hasPrevious = Array.isArray(previousRows);
  const prevByQuery = new Map();
  if (hasPrevious) {
    for (const row of previousRows) {
      const key = row?.keys?.[0];
      if (typeof key === 'string') {
        prevByQuery.set(key, row);
      }
    }
  }

  return (currentRows || []).map((row) => {
    const query = row?.keys?.[0] ?? '';
    const clicks = Number(row?.clicks ?? 0);
    const impressions = Number(row?.impressions ?? 0);
    const ctr = Number(row?.ctr ?? 0);
    const position = Number(row?.position ?? 0);

    if (!hasPrevious) {
      return {
        query,
        clicks,
        impressions,
        ctr,
        position,
        prevClicks: null,
        prevImpressions: null,
        prevCtr: null,
        prevPosition: null,
        clicksDelta: null,
        impressionsDelta: null,
        ctrDelta: null,
        positionDelta: null,
        isNew: false,
      };
    }

    const prev = prevByQuery.get(query);
    const prevClicks = prev ? Number(prev.clicks ?? 0) : 0;
    const prevImpressions = prev ? Number(prev.impressions ?? 0) : 0;
    const prevCtr = prev ? Number(prev.ctr ?? 0) : null;
    const prevPosition = prev ? Number(prev.position ?? 0) : null;

    return {
      query,
      clicks,
      impressions,
      ctr,
      position,
      prevClicks,
      prevImpressions,
      prevCtr,
      prevPosition,
      clicksDelta: clicks - prevClicks,
      impressionsDelta: impressions - prevImpressions,
      ctrDelta: prevCtr !== null ? ctr - prevCtr : null,
      positionDelta: prevPosition !== null ? position - prevPosition : null,
      isNew: !prev,
    };
  });
}

/**
 * Query Search Console for deep keyword performance (up to 25,000 rows, up to
 * 16 months, optional period-over-period comparison, and dimension filters).
 *
 * @returns {Promise<{ok: boolean, data: object|null, error: string|null}>}
 */
export async function querySearchConsoleKeywords(
  siteUrl,
  {
    fetchImpl = fetch,
    now,
    timeZone,
    preset,
    days = DEFAULT_LOOKBACK_DAYS,
    startDate,
    endDate,
    compare = true,
    searchType = 'web',
    device,
    country,
    queryFilter,
    queryOperator = 'contains',
    pageFilter,
    rowLimit = DEFAULT_KEYWORD_ROW_LIMIT,
    dataState = 'all',
  } = {},
) {
  if (!siteUrl) {
    return { ok: false, data: null, error: 'Search Console site URL is not configured.' };
  }

  const stamp = now ?? new Date();
  const tz = timeZone ?? resolveTimeZone();

  let periodInfo;
  try {
    periodInfo = resolveKeywordPeriod({ preset, startDate, endDate, days, now: stamp, timeZone: tz });
  } catch (error) {
    return { ok: false, data: null, error: error.message };
  }

  const normalizedType = ALLOWED_SEARCH_TYPES.has(searchType) ? searchType : 'web';
  const normalizedDevice =
    device && ALLOWED_DEVICES.has(String(device).trim().toUpperCase())
      ? String(device).trim().toUpperCase()
      : null;
  const normalizedCountry =
    country && /^[a-zA-Z]{3}$/.test(String(country).trim())
      ? String(country).trim().toLowerCase()
      : null;
  const clampedLimit = Math.min(
    MAX_KEYWORD_ROW_LIMIT,
    Math.max(1, Math.round(Number(rowLimit) || DEFAULT_KEYWORD_ROW_LIMIT)),
  );
  const normalizedDataState = dataState === 'final' ? 'final' : 'all';

  const dimensionFilterGroups = buildDimensionFilterGroups({
    queryFilter,
    queryOperator,
    pageFilter,
    device: normalizedDevice,
    country: normalizedCountry,
  });

  const buildBody = (range, dimensions, limit) => {
    const body = {
      startDate: range.startDate,
      endDate: range.endDate,
      dimensions,
      type: normalizedType,
      dataState: normalizedDataState,
      rowLimit: limit,
    };
    if (dimensionFilterGroups) {
      body.dimensionFilterGroups = dimensionFilterGroups;
    }
    return body;
  };

  try {
    const token = await getAccessToken(SCOPE, { fetchImpl });
    const endpoint = `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`;
    const dateRowLimit = Math.max(31, periodInfo.spanDays + 2);

    const requests = [
      postJson(endpoint, token, buildBody(periodInfo.period, ['query'], clampedLimit), fetchImpl),
      postJson(endpoint, token, buildBody(periodInfo.period, ['date'], dateRowLimit), fetchImpl),
    ];

    if (compare) {
      requests.push(
        postJson(
          endpoint,
          token,
          buildBody(periodInfo.previousPeriod, ['query'], clampedLimit),
          fetchImpl,
        ),
        postJson(
          endpoint,
          token,
          buildBody(periodInfo.previousPeriod, ['date'], dateRowLimit),
          fetchImpl,
        ),
      );
    }

    const [currentQueries, currentDates, previousQueries, previousDates] = await Promise.all(
      requests,
    );

    const daily = normalizeDateRows(currentDates.rows);
    const previousDaily = compare ? normalizeDateRows(previousDates?.rows) : null;
    const totals = sumTotals(daily);
    const previousTotals = compare ? sumTotals(previousDaily) : null;
    const keywords = mergeKeywordComparison(
      currentQueries.rows || [],
      compare ? previousQueries?.rows || [] : null,
    );

    return {
      ok: true,
      data: {
        siteUrl,
        fetchedAt: new Date().toISOString(),
        period: periodInfo.period,
        previousPeriod: compare ? periodInfo.previousPeriod : null,
        filters: {
          searchType: normalizedType,
          device: normalizedDevice,
          country: normalizedCountry,
          queryFilter: queryFilter ? String(queryFilter).trim() : '',
          pageFilter: pageFilter ? String(pageFilter).trim() : '',
          rowLimit: clampedLimit,
          compare: Boolean(compare),
        },
        totals,
        previousTotals,
        daily,
        previousDaily,
        keywords,
        truncated: (currentQueries.rows || []).length >= clampedLimit,
      },
      error: null,
    };
  } catch (error) {
    return { ok: false, data: null, error: error.message || String(error) };
  }
}

/**
 * Drill down into a single exact keyword: daily trend, ranking landing pages,
 * device breakdown, and top countries.
 *
 * @returns {Promise<{ok: boolean, data: object|null, error: string|null}>}
 */
export async function querySearchConsoleKeywordDetail(
  siteUrl,
  query,
  {
    fetchImpl = fetch,
    now,
    timeZone,
    preset,
    days = DEFAULT_LOOKBACK_DAYS,
    startDate,
    endDate,
    searchType = 'web',
    device,
    country,
    pageFilter,
    dataState = 'all',
  } = {},
) {
  if (!siteUrl) {
    return { ok: false, data: null, error: 'Search Console site URL is not configured.' };
  }
  const exactQuery = typeof query === 'string' ? query.trim() : '';
  if (!exactQuery) {
    return { ok: false, data: null, error: 'A keyword query is required.' };
  }

  const stamp = now ?? new Date();
  const tz = timeZone ?? resolveTimeZone();

  let periodInfo;
  try {
    periodInfo = resolveKeywordPeriod({ preset, startDate, endDate, days, now: stamp, timeZone: tz });
  } catch (error) {
    return { ok: false, data: null, error: error.message };
  }

  const normalizedType = ALLOWED_SEARCH_TYPES.has(searchType) ? searchType : 'web';
  const normalizedDataState = dataState === 'final' ? 'final' : 'all';
  const dimensionFilterGroups = buildDimensionFilterGroups({
    exactQuery,
    pageFilter,
    device,
    country,
  });

  const buildBody = (dimensions, limit) => ({
    startDate: periodInfo.period.startDate,
    endDate: periodInfo.period.endDate,
    dimensions,
    type: normalizedType,
    dataState: normalizedDataState,
    rowLimit: limit,
    dimensionFilterGroups,
  });

  try {
    const token = await getAccessToken(SCOPE, { fetchImpl });
    const endpoint = `${API_BASE}/sites/${encodeSite(siteUrl)}/searchAnalytics/query`;
    const dateRowLimit = Math.max(31, periodInfo.spanDays + 2);

    const [byDate, byPage, byDevice, byCountry] = await Promise.all([
      postJson(endpoint, token, buildBody(['date'], dateRowLimit), fetchImpl),
      postJson(endpoint, token, buildBody(['page'], 50), fetchImpl),
      postJson(endpoint, token, buildBody(['device'], 10), fetchImpl),
      postJson(endpoint, token, buildBody(['country'], 25), fetchImpl),
    ]);

    const daily = normalizeDateRows(byDate.rows);
    const pages = (byPage.rows || []).map((row) => ({
      page: row?.keys?.[0] ?? '',
      clicks: Number(row?.clicks ?? 0),
      impressions: Number(row?.impressions ?? 0),
      ctr: Number(row?.ctr ?? 0),
      position: Number(row?.position ?? 0),
    }));
    const devices = (byDevice.rows || []).map((row) => ({
      device: row?.keys?.[0] ?? '',
      clicks: Number(row?.clicks ?? 0),
      impressions: Number(row?.impressions ?? 0),
      ctr: Number(row?.ctr ?? 0),
      position: Number(row?.position ?? 0),
    }));
    const countries = (byCountry.rows || []).map((row) => ({
      country: row?.keys?.[0] ?? '',
      clicks: Number(row?.clicks ?? 0),
      impressions: Number(row?.impressions ?? 0),
      ctr: Number(row?.ctr ?? 0),
      position: Number(row?.position ?? 0),
    }));

    return {
      ok: true,
      data: {
        query: exactQuery,
        period: periodInfo.period,
        totals: sumTotals(daily),
        daily,
        pages,
        devices,
        countries,
      },
      error: null,
    };
  } catch (error) {
    return { ok: false, data: null, error: error.message || String(error) };
  }
}