import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { resetGoogleCredentials } from '../src/lib/google.js';
import {
  SOURCE_KEY,
  SCOPE,
  adsenseConfigFromApp,
  computeHealthSignals,
  fetchAdSense,
  normalizeAccountId,
  paymentDateFor,
  periodFor,
  shapeFormatReport,
  shapeReport,
} from '../src/sources/adsense.js';

/**
 * AdSense source tests — pure module level.
 *
 * globalThis.fetch is stubbed and restored; nothing hits the network. The
 * service-account key is generated per run (never a checked-in secret). Route
 * wiring is out of scope here (the router is shared and guarded elsewhere).
 */

const ACCOUNT_ID = 'pub-1234567890123456';

// A fake service-account key generated per run — never a checked-in secret.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const SERVICE_ACCOUNT = {
  type: 'service_account',
  project_id: 'test-project',
  private_key_id: 'test-key-id',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  client_email: 'test-runner@test-project.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
};

/** A fetch-shaped response: `ok`/`status`/`json()`/`text()`. */
function jsonResponse(body, { status = 200 } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

/** A response whose body is not JSON, to exercise the parse guard. */
function nonJsonResponse({ status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    },
    text: async () => '<html>not json</html>',
  };
}

/**
 * Stub global.fetch and install the fake credentials. Returns the captured
 * calls and a restore fn. Credential caches are cleared on both ends so no
 * stub token leaks between tests.
 */
function stubFetch(script) {
  const original = globalThis.fetch;
  const savedCreds = process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64;
  const calls = [];

  process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 = Buffer.from(
    JSON.stringify(SERVICE_ACCOUNT),
    'utf8',
  ).toString('base64');
  resetGoogleCredentials();

  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const matcher = script.find((entry) => entry.match(String(url), init));
    if (!matcher) throw new Error(`unexpected fetch to ${url}`);
    return matcher.response(String(url), init);
  };

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
      if (savedCreds === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64;
      else process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 = savedCreds;
      resetGoogleCredentials();
    },
  };
}

/** Always answer the OAuth token endpoint first. */
const TOKEN_ENTRY = {
  match: (url) => url.includes('oauth2.googleapis.com'),
  response: () => jsonResponse({ access_token: 'stub-access-token', expires_in: 3600 }),
};

/** A `ReportResult` header set + rows, canonical order (dimension first). */
function reportBody({ headersOrder = 'canonical' } = {}) {
  const canonical = [
    { name: 'DATE', type: 'DIMENSION' },
    { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
    { name: 'PAGE_VIEWS', type: 'METRIC_TALLY' },
    { name: 'IMPRESSIONS', type: 'METRIC_TALLY' },
    { name: 'CLICKS', type: 'METRIC_TALLY' },
    { name: 'PAGE_VIEWS_RPM', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
    { name: 'PAGE_VIEWS_CTR', type: 'METRIC_RATIO' },
    { name: 'IMPRESSIONS_CTR', type: 'METRIC_RATIO' },
    { name: 'ACTIVE_VIEW_VIEWABILITY', type: 'METRIC_RATIO' },
    { name: 'AD_REQUESTS_COVERAGE', type: 'METRIC_RATIO' },
  ];

  const values = {
    DATE: null,
    ESTIMATED_EARNINGS: null,
    PAGE_VIEWS: null,
    IMPRESSIONS: null,
    CLICKS: null,
    PAGE_VIEWS_RPM: null,
    PAGE_VIEWS_CTR: null,
    IMPRESSIONS_CTR: null,
    ACTIVE_VIEW_VIEWABILITY: null,
    AD_REQUESTS_COVERAGE: null,
  };

  const dayRows = [
    {
      DATE: '2026-11-02',
      ESTIMATED_EARNINGS: '2.50',
      PAGE_VIEWS: '1500',
      IMPRESSIONS: '4000',
      CLICKS: '75',
      PAGE_VIEWS_RPM: '1.67',
      PAGE_VIEWS_CTR: '0.05',
      IMPRESSIONS_CTR: '0.01875',
      ACTIVE_VIEW_VIEWABILITY: '0.64',
      AD_REQUESTS_COVERAGE: '0.90',
    },
    {
      DATE: '2026-11-01',
      ESTIMATED_EARNINGS: '1.00',
      PAGE_VIEWS: '1000',
      IMPRESSIONS: '3000',
      CLICKS: '50',
      PAGE_VIEWS_RPM: '1.00',
      PAGE_VIEWS_CTR: '0.05',
      IMPRESSIONS_CTR: '0.016667',
      ACTIVE_VIEW_VIEWABILITY: '0.50',
      AD_REQUESTS_COVERAGE: '0.80',
    },
  ];

  const headers = headersOrder === 'canonical' ? canonical : [...canonical].reverse();
  const rows = dayRows.map((day) => ({
    cells: headers.map((h) => ({ value: String(day[h.name] ?? values[h.name] ?? '') })),
  }));

  return { headers, rows };
}

/** A `PLATFORM_TYPE_NAME` × `AD_FORMAT_NAME` report fixture. */
function formatReportBody() {
  return {
    headers: [
      { name: 'PLATFORM_TYPE_NAME', type: 'DIMENSION' },
      { name: 'AD_FORMAT_NAME', type: 'DIMENSION' },
      { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
      { name: 'IMPRESSIONS', type: 'METRIC_TALLY' },
      { name: 'CLICKS', type: 'METRIC_TALLY' },
      { name: 'IMPRESSIONS_CTR', type: 'METRIC_RATIO' },
      { name: 'IMPRESSIONS_RPM', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
      { name: 'ACTIVE_VIEW_VIEWABILITY', type: 'METRIC_RATIO' },
    ],
    rows: [
      {
        cells: [
          { value: 'Mobile' },
          { value: 'In-page' },
          { value: '2.00' },
          { value: '2500' },
          { value: '40' },
          { value: '0.016' },
          { value: '0.80' },
          { value: '0.55' },
        ],
      },
      {
        cells: [
          { value: 'Desktop' },
          { value: 'Anchor' },
          { value: '6.00' },
          { value: '5000' },
          { value: '120' },
          { value: '0.024' },
          { value: '1.20' },
          { value: '0.72' },
        ],
      },
    ],
  };
}

function isFormatsRequest(url) {
  return url.includes('AD_FORMAT_NAME') || url.includes('PLATFORM_TYPE_NAME');
}

test('SOURCE_KEY and SCOPE are the AdSense readonly pair', () => {
  assert.equal(SOURCE_KEY, 'adsense');
  assert.equal(SCOPE, 'https://www.googleapis.com/auth/adsense.readonly');
});

test('happy path: report maps by header name, micros converted, daily sorted', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    {
      match: (url) => url.includes('/reports:generate') && isFormatsRequest(url),
      response: () => jsonResponse(formatReportBody()),
    },
    {
      match: (url) => url.includes('/reports:generate'),
      response: () => jsonResponse(reportBody()),
    },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });

    assert.equal(result.ok, true);
    assert.ok(result.fetchedAt, 'a fetch timestamp is recorded');
    assert.equal(typeof result.period.startDate, 'string');
    assert.equal(typeof result.period.endDate, 'string');

    // Summary totals: earnings in currency units, not micros.
    assert.equal(result.sections.summary.ok, true);
    assert.equal(result.sections.summary.currency, 'USD');
    assert.equal(result.sections.summary.estimatedEarnings, 3.5, '2500000 + 1000000 micros -> 3.5');
    assert.equal(result.sections.summary.pageViews, 2500);
    assert.equal(result.sections.summary.impressions, 7000);
    assert.equal(result.sections.summary.clicks, 125);
    assert.equal(result.sections.summary.pageViewsCtr, 0.05);
    assert.equal(result.sections.summary.impressionsCtr, 0.017857);
    assert.equal(result.sections.summary.viewability, 0.58);
    assert.equal(result.sections.summary.coverage, 0.86);

    // Daily is ascending by date and each row carries currency-unit earnings and new metrics.
    assert.equal(result.sections.daily.ok, true);
    assert.equal(result.sections.daily.rows.length, 2);
    assert.deepEqual(
      result.sections.daily.rows.map((row) => row.date),
      ['2026-11-01', '2026-11-02'],
    );
    assert.equal(result.sections.daily.rows[0].estimatedEarnings, 1);
    assert.equal(result.sections.daily.rows[1].estimatedEarnings, 2.5);
    assert.equal(result.sections.daily.rows[0].viewability, 0.5);
    assert.equal(result.sections.daily.rows[1].viewability, 0.64);
    assert.equal(result.sections.daily.rows[0].coverage, 0.8);
    assert.equal(result.sections.daily.rows[1].coverage, 0.9);

    // Formats section is populated and sorted descending by earnings.
    assert.equal(result.sections.formats.ok, true);
    assert.equal(result.sections.formats.windowDays, 7);
    assert.equal(result.sections.formats.currency, 'USD');
    assert.equal(result.sections.formats.totalEarnings, 8);
    assert.equal(result.sections.formats.rows.length, 2);
    assert.equal(result.sections.formats.rows[0].format, 'Anchor');
    assert.equal(result.sections.formats.rows[0].shareRatio, 0.75);
    assert.equal(result.sections.formats.rows[1].format, 'In-page');
    assert.equal(result.sections.formats.rows[1].shareRatio, 0.25);

    // Health section is always present when daily report succeeds.
    assert.equal(result.sections.health.ok, true);
    assert.ok(Array.isArray(result.sections.health.alerts));

    // The account id is embedded without the accounts/ prefix and the bearer
    // token is sent on both daily and formats reports.
    const reportCalls = stub.calls.filter((c) => c.url.includes('/reports:generate'));
    assert.equal(reportCalls.length, 2);

    const dailyCall = reportCalls.find((c) => !isFormatsRequest(c.url));
    assert.ok(dailyCall.url.includes(`/accounts/${ACCOUNT_ID}/reports:generate`));
    assert.equal(dailyCall.init.headers.authorization, 'Bearer stub-access-token');
    assert.ok(dailyCall.url.includes('dimensions=DATE'));
    assert.ok(dailyCall.url.includes('metrics=ESTIMATED_EARNINGS'));
    assert.ok(dailyCall.url.includes('PAGE_VIEWS_CTR'));
    assert.ok(dailyCall.url.includes('IMPRESSIONS_CTR'));
    assert.ok(dailyCall.url.includes('ACTIVE_VIEW_VIEWABILITY'));
    assert.ok(dailyCall.url.includes('AD_REQUESTS_COVERAGE'));

    const formatCall = reportCalls.find((c) => isFormatsRequest(c.url));
    assert.ok(formatCall.url.includes('dimensions=PLATFORM_TYPE_NAME'));
    assert.ok(formatCall.url.includes('dimensions=AD_FORMAT_NAME'));
    assert.ok(formatCall.url.includes('IMPRESSIONS_RPM'));
    assert.ok(formatCall.url.includes('orderBy=-ESTIMATED_EARNINGS'));
  } finally {
    stub.restore();
  }
});

test('rows are mapped BY HEADER NAME even when the header order is shuffled', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    {
      match: (url) => url.includes('/reports:generate'),
      response: () => jsonResponse(reportBody({ headersOrder: 'reversed' })),
    },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });

    assert.equal(result.sections.summary.ok, true);
    // Same numbers land on the same fields despite the reversed column order.
    assert.equal(result.sections.summary.pageViews, 2500);
    assert.equal(result.sections.summary.impressions, 7000);
    assert.equal(result.sections.summary.clicks, 125);
    assert.equal(result.sections.summary.estimatedEarnings, 3.5);

    const day = result.sections.daily.rows.find((row) => row.date === '2026-11-02');
    assert.equal(day.pageViews, 1500);
    assert.equal(day.impressions, 4000);
    assert.equal(day.clicks, 75);
    assert.equal(day.estimatedEarnings, 2.5);
  } finally {
    stub.restore();
  }
});

test('an empty rows array is a legitimate empty result with zeros', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    {
      match: (url) => url.includes('/reports:generate'),
      response: () => jsonResponse({ headers: reportBody().headers, rows: [] }),
    },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });

    assert.equal(result.ok, true, 'no rows is not an error');
    assert.equal(result.sections.summary.ok, true);
    assert.equal(result.sections.summary.estimatedEarnings, 0);
    assert.equal(result.sections.summary.pageViews, 0);
    assert.equal(result.sections.summary.impressions, 0);
    assert.equal(result.sections.summary.clicks, 0);
    assert.equal(result.sections.daily.ok, true);
    assert.deepEqual(result.sections.daily.rows, []);
  } finally {
    stub.restore();
  }
});

test('a missing rows key is treated the same as an empty result', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    { match: (url) => url.includes('/reports:generate'), response: () => jsonResponse({ headers: [] }) },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });
    assert.equal(result.ok, true);
    assert.equal(result.sections.summary.pageViews, 0);
    assert.deepEqual(result.sections.daily.rows, []);
  } finally {
    stub.restore();
  }
});

test('an HTTP 500 fails with the status in the message', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    {
      match: (url) => url.includes('/reports:generate'),
      response: () => jsonResponse({ error: { message: 'backend error' } }, { status: 500 }),
    },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });
    assert.equal(result.ok, false);
    assert.equal(result.sections.summary.ok, false);
    assert.equal(result.sections.daily.ok, false);
    assert.match(result.sections.summary.error, /HTTP 500/);
    assert.match(result.sections.summary.error, /backend error/);
  } finally {
    stub.restore();
  }
});

test('a non-JSON body fails with a "not valid JSON" error', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    { match: (url) => url.includes('/reports:generate'), response: () => nonJsonResponse() },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });
    assert.equal(result.ok, false);
    assert.match(result.sections.summary.error, /not valid JSON/);
  } finally {
    stub.restore();
  }
});

test('a thrown network error is returned, not raised', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    {
      match: (url) => url.includes('/reports:generate'),
      response: () => {
        throw new Error('socket hang up');
      },
    },
  ]);

  try {
    const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });
    assert.equal(result.ok, false);
    assert.match(result.sections.summary.error, /socket hang up/);
  } finally {
    stub.restore();
  }
});

test('fetchAdSense throws only when accountId is missing', async () => {
  await assert.rejects(
    () => fetchAdSense({}, { fetchImpl: async () => jsonResponse({}) }),
    /adsense: missing required config field\(s\): accountId/,
  );
  await assert.rejects(() => fetchAdSense(undefined, { fetchImpl: async () => jsonResponse({}) }));
});

test('an accounts/ prefix on the account id is stripped', async () => {
  const stub = stubFetch([
    TOKEN_ENTRY,
    { match: (url) => url.includes('/reports:generate'), response: () => jsonResponse(reportBody()) },
  ]);

  try {
    await fetchAdSense(
      { accountId: `accounts/${ACCOUNT_ID}` },
      { fetchImpl: globalThis.fetch },
    );
    const reportCall = stub.calls.find((c) => c.url.includes('/reports:generate'));
    assert.ok(
      reportCall.url.includes(`/accounts/${ACCOUNT_ID}/reports:generate`),
      'no doubled accounts/ prefix in the path',
    );
    assert.ok(!reportCall.url.includes('accounts/accounts/'));
  } finally {
    stub.restore();
  }
});

test('normalizeAccountId strips a leading accounts/ prefix only', () => {
  assert.equal(normalizeAccountId(ACCOUNT_ID), ACCOUNT_ID);
  assert.equal(normalizeAccountId(`accounts/${ACCOUNT_ID}`), ACCOUNT_ID);
  assert.equal(normalizeAccountId('  accounts/pub-999  '), 'pub-999');
  assert.equal(normalizeAccountId(''), '');
  assert.equal(normalizeAccountId(null), '');
});

test('shapeReport normalizes rows, parses currency units and sorts ascending', () => {
  const shaped = shapeReport({
    headers: [
      { name: 'DATE', type: 'DIMENSION' },
      { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'EUR' },
      { name: 'PAGE_VIEWS', type: 'METRIC_TALLY' },
    ],
    rows: [
      { cells: [{ value: '2026-11-03' }, { value: '0.50' }, { value: '10' }] },
      { cells: [{ value: '2026-11-01' }, { value: '1.00' }, { value: '5' }] },
    ],
  });

  assert.equal(shaped.currency, 'EUR');
  assert.deepEqual(
    shaped.daily.map((row) => row.date),
    ['2026-11-01', '2026-11-03'],
  );
  assert.equal(shaped.daily[0].estimatedEarnings, 1);
  assert.equal(shaped.summary.estimatedEarnings, 1.5);
  assert.equal(shaped.summary.pageViews, 15);
  // RPM recomputed from the summed totals: 1.5 / 15 * 1000.
  assert.equal(shaped.summary.rpm, 100);
});

test('shapeReport tolerates a bare-array row shape and missing headers', () => {
  const shaped = shapeReport({
    headers: [{ name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' }],
    rows: [['2.00']],
  });
  assert.equal(shaped.daily.length, 1);
  assert.equal(shaped.daily[0].date, null, 'a row with no DATE header has a null date');
  assert.equal(shaped.daily[0].estimatedEarnings, 2);

  const empty = shapeReport(null);
  assert.deepEqual(empty.daily, []);
  assert.equal(empty.summary.estimatedEarnings, 0);
  assert.equal(empty.currency, null);
});

test('periodFor / paymentDateFor produce an inclusive 30-day ISO window', () => {
  const now = new Date('2026-11-21T15:00:00Z');
  const period = periodFor(30, now);
  assert.match(period.startDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(period.endDate, '2026-11-21');
  assert.equal(period.startDate, '2026-10-23', '30 inclusive days back from Nov 21');

  // The alias matches periodFor exactly.
  assert.deepEqual(paymentDateFor(30, now), period);

  const span = (Date.parse(period.endDate) - Date.parse(period.startDate)) / 86400000;
  assert.equal(span, 29, '30 inclusive days spans 29 boundaries');
});

test('adsenseConfigFromApp reads the environment first, then config', () => {
  assert.deepEqual(adsenseConfigFromApp({}, { ADSENSE_ACCOUNT_ID: ACCOUNT_ID }), {
    accountId: ACCOUNT_ID,
  });

  const fromFile = { sources: { adsense: { config: { accountId: 'pub-from-file' } } } };
  assert.deepEqual(adsenseConfigFromApp(fromFile, {}), { accountId: 'pub-from-file' });

  // The environment wins over the mounted config.
  assert.deepEqual(adsenseConfigFromApp(fromFile, { ADSENSE_ACCOUNT_ID: ACCOUNT_ID }), {
    accountId: ACCOUNT_ID,
  });

  assert.deepEqual(adsenseConfigFromApp(undefined, {}), { accountId: null });

  assert.deepEqual(
    adsenseConfigFromApp(
      {},
      {
        ADSENSE_ACCOUNT_ID: ACCOUNT_ID,
        ADSENSE_REFRESH_TOKEN: 'rt-123',
        GOOGLE_CLIENT_ID: 'cid',
        GOOGLE_CLIENT_SECRET: 'csec',
      },
    ),
    {
      accountId: ACCOUNT_ID,
      refreshToken: 'rt-123',
      clientId: 'cid',
      clientSecret: 'csec',
    },
  );
});

test('fetchAdSense exposes today and yesterday rows from the daily report', async () => {
  const report = {
    headers: [
      { name: 'DATE', type: 'DIMENSION' },
      { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
      { name: 'PAGE_VIEWS', type: 'METRIC_TALLY' },
      { name: 'IMPRESSIONS', type: 'METRIC_TALLY' },
      { name: 'CLICKS', type: 'METRIC_TALLY' },
      { name: 'PAGE_VIEWS_RPM', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
    ],
    rows: [
      { cells: [{ value: '2026-12-14' }, { value: '12.50' }, { value: '1000' }, { value: '3000' }, { value: '20' }, { value: '12.5' }] },
      { cells: [{ value: '2026-12-15' }, { value: '4.20' }, { value: '400' }, { value: '1200' }, { value: '8' }, { value: '10.5' }] },
    ],
  };

  const result = await fetchAdSense(
    { accountId: ACCOUNT_ID },
    {
      now: () => new Date('2026-12-15T14:00:00Z'),
      tokenFn: async () => 'stub-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => report,
      }),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.sections.daily.todayDate, '2026-12-15');
  assert.equal(result.sections.daily.yesterdayDate, '2026-12-14');
  assert.equal(result.sections.daily.today.estimatedEarnings, 4.2);
  assert.equal(result.sections.daily.yesterday.estimatedEarnings, 12.5);
});

test('fetchAdSense uses the configured timeZone so evening EST does not roll over to UTC tomorrow', async () => {
  const report = {
    headers: [
      { name: 'DATE', type: 'DIMENSION' },
      { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
      { name: 'PAGE_VIEWS', type: 'METRIC_TALLY' },
      { name: 'IMPRESSIONS', type: 'METRIC_TALLY' },
      { name: 'CLICKS', type: 'METRIC_TALLY' },
      { name: 'PAGE_VIEWS_RPM', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
    ],
    rows: [
      { cells: [{ value: '2026-12-14' }, { value: '8.27' }, { value: '900' }, { value: '2500' }, { value: '15' }, { value: '9.19' }] },
      { cells: [{ value: '2026-12-15' }, { value: '10.08' }, { value: '1100' }, { value: '3100' }, { value: '22' }, { value: '9.16' }] },
    ],
  };

  let requestedUrl = '';
  const result = await fetchAdSense(
    { accountId: ACCOUNT_ID, timeZone: 'America/New_York' },
    {
      // 7:14 PM EST on Dec 15 = 00:14 UTC on Dec 16.
      now: () => new Date('2026-12-16T00:14:00Z'),
      tokenFn: async () => 'stub-token',
      fetchImpl: async (url) => {
        requestedUrl = String(url);
        return {
          ok: true,
          status: 200,
          json: async () => report,
        };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.match(requestedUrl, /reportingTimeZone=ACCOUNT_TIME_ZONE/);
  assert.equal(result.period.endDate, '2026-12-15');
  assert.equal(result.sections.daily.todayDate, '2026-12-15');
  assert.equal(result.sections.daily.yesterdayDate, '2026-12-14');
  assert.equal(result.sections.daily.today.estimatedEarnings, 10.08);
  assert.equal(result.sections.daily.yesterday.estimatedEarnings, 8.27);
});

test('shapeReport decodes missing/omitted new health columns gracefully as null', () => {
  const shaped = shapeReport({
    headers: [
      { name: 'DATE', type: 'DIMENSION' },
      { name: 'ESTIMATED_EARNINGS', type: 'METRIC_CURRENCY', currencyCode: 'USD' },
      { name: 'PAGE_VIEWS', type: 'METRIC_TALLY' },
    ],
    rows: [{ cells: [{ value: '2026-11-01' }, { value: '5.00' }, { value: '100' }] }],
  });

  assert.equal(shaped.daily[0].pageViewsCtr, null);
  assert.equal(shaped.daily[0].impressionsCtr, null);
  assert.equal(shaped.daily[0].viewability, null);
  assert.equal(shaped.daily[0].coverage, null);
  assert.equal(shaped.summary.viewability, null);
  assert.equal(shaped.summary.coverage, null);
  assert.equal(shaped.summary.pageViewsCtr, 0);
  assert.equal(shaped.summary.impressionsCtr, null);
});

test('shapeFormatReport computes shares, sorts earnings desc, and handles empty/null reports', () => {
  const shaped = shapeFormatReport(formatReportBody(), { days: 7 });
  assert.equal(shaped.windowDays, 7);
  assert.equal(shaped.currency, 'USD');
  assert.equal(shaped.totalEarnings, 8);
  assert.deepEqual(
    shaped.rows.map((r) => ({ platform: r.platform, format: r.format, share: r.shareRatio })),
    [
      { platform: 'Desktop', format: 'Anchor', share: 0.75 },
      { platform: 'Mobile', format: 'In-page', share: 0.25 },
    ],
  );
  assert.equal(shaped.rows[0].impressions, 5000);
  assert.equal(shaped.rows[0].clicks, 120);
  assert.equal(shaped.rows[0].impressionsCtr, 0.024);
  assert.equal(shaped.rows[0].impressionsRpm, 1.2);
  assert.equal(shaped.rows[0].viewability, 0.72);

  const empty = shapeFormatReport({ headers: [], rows: [] }, { days: 7 });
  assert.equal(empty.totalEarnings, 0);
  assert.deepEqual(empty.rows, []);

  const missing = shapeFormatReport(null);
  assert.equal(missing.windowDays, 7);
  assert.equal(missing.currency, null);
  assert.equal(missing.totalEarnings, 0);
  assert.deepEqual(missing.rows, []);
});

test('fetchAdSense degrades only sections.formats on HTTP 403 or 500 while daily succeeds', async () => {
  for (const status of [403, 500]) {
    const stub = stubFetch([
      TOKEN_ENTRY,
      {
        match: (url) => url.includes('/reports:generate') && isFormatsRequest(url),
        response: () => jsonResponse({ error: { message: 'formats forbidden' } }, { status }),
      },
      {
        match: (url) => url.includes('/reports:generate'),
        response: () => jsonResponse(reportBody()),
      },
    ]);

    try {
      const result = await fetchAdSense({ accountId: ACCOUNT_ID }, { fetchImpl: globalThis.fetch });
      assert.equal(result.ok, true, `source stays ok when formats returns ${status}`);
      assert.equal(result.sections.summary.ok, true);
      assert.equal(result.sections.daily.ok, true);
      assert.equal(result.sections.health.ok, true);
      assert.equal(result.sections.formats.ok, false);
      assert.match(result.sections.formats.error, new RegExp(`HTTP ${status}`));
      assert.match(result.sections.formats.error, /formats forbidden/);
    } finally {
      stub.restore();
    }
  }
});

test('fetchAdSense rolls up MTD weighted CTR, viewability, and coverage', async () => {
  const report = {
    headers: reportBody().headers,
    rows: [
      {
        cells: [
          { value: '2026-11-30' },
          { value: '10.00' },
          { value: '2000' },
          { value: '5000' },
          { value: '40' },
          { value: '5.00' },
          { value: '0.02' },
          { value: '0.008' },
          { value: '0.30' },
          { value: '0.50' },
        ],
      },
      {
        cells: [
          { value: '2026-12-01' },
          { value: '4.00' },
          { value: '1000' },
          { value: '2000' },
          { value: '20' },
          { value: '4.00' },
          { value: '0.02' },
          { value: '0.01' },
          { value: '0.60' },
          { value: '0.80' },
        ],
      },
      {
        cells: [
          { value: '2026-12-02' },
          { value: '8.00' },
          { value: '3000' },
          { value: '6000' },
          { value: '100' },
          { value: '2.67' },
          { value: '0.033333' },
          { value: '0.016667' },
          { value: '0.70' },
          { value: '0.90' },
        ],
      },
    ],
  };

  const result = await fetchAdSense(
    { accountId: ACCOUNT_ID, timeZone: 'UTC' },
    {
      now: () => new Date('2026-12-02T12:00:00Z'),
      tokenFn: async () => 'stub-token',
      fetchImpl: async (url) =>
        jsonResponse(isFormatsRequest(String(url)) ? formatReportBody() : report),
    },
  );

  assert.equal(result.ok, true);
  // MTD only includes 2026-12-01 and 2026-12-02 (excludes 2026-11-30).
  assert.equal(result.sections.mtd.pageViews, 4000);
  assert.equal(result.sections.mtd.impressions, 8000);
  assert.equal(result.sections.mtd.clicks, 120);
  assert.equal(result.sections.mtd.pageViewsCtr, 0.03);
  assert.equal(result.sections.mtd.impressionsCtr, 0.015);
  // Viewability weighted by impressions: (0.60*2000 + 0.70*6000) / 8000 = 0.675
  assert.equal(result.sections.mtd.viewability, 0.675);
  // Coverage weighted by pageViews: (0.80*1000 + 0.90*3000) / 4000 = 0.875
  assert.equal(result.sections.mtd.coverage, 0.875);
});

function makeDailySeries(count, overrides = {}) {
  const rows = [];
  const start = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < count; i += 1) {
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    rows.push({
      date,
      estimatedEarnings: 5,
      pageViews: 1000,
      impressions: 2500,
      clicks: 20,
      rpm: 5,
      pageViewsCtr: 0.02,
      impressionsCtr: 0.008,
      viewability: 0.62,
      coverage: 0.88,
      ...overrides[i],
    });
  }
  return rows;
}

test('computeHealthSignals returns empty alerts and clean baseline on normal series', () => {
  const rows = makeDailySeries(12, {
    10: { pageViewsCtr: 0.022, viewability: 0.6, coverage: 0.85 }, // yesterday
    11: { pageViewsCtr: 0.09, impressions: 200, viewability: 0.2, coverage: 0.4 }, // noisy today
  });

  const health = computeHealthSignals(rows);
  assert.equal(health.ok, true);
  assert.deepEqual(health.alerts, []);
  // Baseline excludes today & yesterday (indices 0..9 only).
  assert.equal(health.baseline.pageViewsCtr, 0.02);
  assert.equal(health.baseline.impressionsCtr, 0.008);
  assert.equal(health.baseline.viewability, 0.62);
  assert.equal(health.baseline.coverage, 0.88);
});

test('computeHealthSignals triggers ctrSpike on latest complete day and high-volume today only', () => {
  // Latest complete day (index 10) spikes >= 2x baseline (0.02 -> 0.05) and >= 0.03.
  const yesterdaySpike = makeDailySeries(12, {
    10: { pageViewsCtr: 0.05, clicks: 50 },
    11: { pageViewsCtr: 0.02, impressions: 100 },
  });
  const res1 = computeHealthSignals(yesterdaySpike);
  assert.ok(res1.alerts.some((a) => a.code === 'ctrSpike' && a.severity === 'warn'));

  // Today (index 11) spikes with impressions >= 500 -> triggers.
  const todaySpike = makeDailySeries(12, {
    11: { pageViewsCtr: 0.045, clicks: 45, impressions: 600 },
  });
  const res2 = computeHealthSignals(todaySpike);
  assert.ok(res2.alerts.some((a) => a.code === 'ctrSpike'));

  // Today spikes with impressions < 500 -> ignored (uses yesterday).
  const todayNoisy = makeDailySeries(12, {
    11: { pageViewsCtr: 0.08, clicks: 80, impressions: 499 },
  });
  const res3 = computeHealthSignals(todayNoisy);
  assert.ok(!res3.alerts.some((a) => a.code === 'ctrSpike'));

  // >= 2x baseline (0.01 -> 0.025) but < 0.03 minimum -> does not trigger.
  const belowMin = makeDailySeries(12, {
    0: { clicks: 10, pageViewsCtr: 0.01 },
    1: { clicks: 10, pageViewsCtr: 0.01 },
    2: { clicks: 10, pageViewsCtr: 0.01 },
    3: { clicks: 10, pageViewsCtr: 0.01 },
    4: { clicks: 10, pageViewsCtr: 0.01 },
    5: { clicks: 10, pageViewsCtr: 0.01 },
    6: { clicks: 10, pageViewsCtr: 0.01 },
    7: { clicks: 10, pageViewsCtr: 0.01 },
    8: { clicks: 10, pageViewsCtr: 0.01 },
    9: { clicks: 10, pageViewsCtr: 0.01 },
    10: { clicks: 25, pageViewsCtr: 0.025 },
  });
  const res4 = computeHealthSignals(belowMin);
  assert.ok(!res4.alerts.some((a) => a.code === 'ctrSpike'));
});

test('computeHealthSignals triggers lowViewability (floor & drop) and lowCoverage', () => {
  // Below 35% floor.
  const floorRows = makeDailySeries(12, {
    10: { viewability: 0.31, coverage: 0.60 },
  });
  const floorHealth = computeHealthSignals(floorRows);
  assert.ok(floorHealth.alerts.some((a) => a.code === 'lowViewability'));
  assert.ok(floorHealth.alerts.some((a) => a.code === 'lowCoverage'));

  // Above 35% floor (0.45) but dropped > 15pp below 0.62 baseline (17pp drop).
  const dropRows = makeDailySeries(12, {
    10: { viewability: 0.45, coverage: 0.80 },
  });
  const dropHealth = computeHealthSignals(dropRows);
  const viewAlert = dropHealth.alerts.find((a) => a.code === 'lowViewability');
  assert.ok(viewAlert, 'sharp drop triggers lowViewability');
  assert.match(viewAlert.detail, /dropped 17\.0 pp/);
  assert.ok(!dropHealth.alerts.some((a) => a.code === 'lowCoverage'));

  // Empty series returns safe nulls and no alerts.
  const empty = computeHealthSignals([]);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.alerts, []);
  assert.deepEqual(empty.baseline, {
    pageViewsCtr: null,
    impressionsCtr: null,
    viewability: null,
    coverage: null,
  });
});