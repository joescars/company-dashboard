import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cloudflareConfigFromApp,
  fetchCloudflare,
  isGoogleSearchReferrerHost,
  shapePages,
  shapeTraffic,
  shapeWaf,
  shapeWebAnalytics,
  shapeWorkers,
  SOURCE_KEY,
} from '../src/sources/cloudflare.js';

const FIXED_NOW = () => new Date('2026-07-15T12:00:00.000Z');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const SAMPLE_TRAFFIC_GROUPS = [
  {
    dimensions: { date: '2026-07-14' },
    sum: {
      requests: 1000,
      bytes: 5_000_000,
      cachedRequests: 750,
      cachedBytes: 4_000_000,
      threats: 3,
      pageViews: 400,
      responseStatusMap: [
        { edgeResponseStatus: 200, requests: 950 },
        { edgeResponseStatus: 404, requests: 40 },
        { edgeResponseStatus: 502, requests: 10 },
      ],
    },
    uniq: { uniques: 250 },
  },
  {
    dimensions: { date: '2026-07-15' },
    sum: {
      requests: 2000,
      bytes: 10_000_000,
      cachedRequests: 1600,
      cachedBytes: 8_500_000,
      threats: 5,
      pageViews: 850,
      responseStatusMap: [
        { edgeResponseStatus: 200, requests: 1940 },
        { edgeResponseStatus: 403, requests: 45 },
        { edgeResponseStatus: 429, requests: 10 },
        { edgeResponseStatus: 500, requests: 5 },
      ],
    },
    uniq: { uniques: 500 },
  },
];

const SAMPLE_WAF_GROUPS = [
  {
    count: 120,
    dimensions: {
      action: 'block',
      source: 'firewallManaged',
      ruleId: 'rule-managed-1',
      description: 'Version Control - Information Disclosure',
    },
  },
  {
    count: 45,
    dimensions: {
      action: 'managed_challenge',
      source: 'firewallCustom',
      ruleId: 'rule-custom-1',
      description: 'Geography-based rule [Template]',
    },
  },
  {
    count: 30,
    dimensions: {
      action: 'block',
      source: 'rateLimit',
      ruleId: 'rule-rl-1',
      description: '',
    },
  },
];

const SAMPLE_WAF_ASNS = [
  {
    count: 95,
    dimensions: {
      clientASNDescription: 'Tencent Building, Kejizhongyi Avenue',
      clientCountryName: 'SG',
      action: 'block',
    },
  },
  {
    count: 30,
    dimensions: {
      clientASNDescription: 'Amazon.com, Inc.',
      clientCountryName: 'US',
      action: 'block',
    },
  },
];

const SAMPLE_WORKERS_GROUPS = [
  {
    dimensions: { date: '2026-07-14', scriptName: 'api-edge' },
    sum: { requests: 5000, errors: 10, subrequests: 1200 },
    quantiles: { cpuTimeP50: 800, cpuTimeP99: 4200 },
  },
  {
    dimensions: { date: '2026-07-15', scriptName: 'api-edge' },
    sum: { requests: 7000, errors: 14, subrequests: 1800 },
    quantiles: { cpuTimeP50: 900, cpuTimeP99: 6500 },
  },
  {
    dimensions: { date: '2026-07-15', scriptName: 'img-proxy' },
    sum: { requests: 2000, errors: 0, subrequests: 2000 },
    quantiles: { cpuTimeP50: 500, cpuTimeP99: 1500 },
  },
];

const SAMPLE_WEB_ANALYTICS_DAILY = [
  { dimensions: { date: '2026-07-14' }, count: 1200, sum: { visits: 900 } },
  { dimensions: { date: '2026-07-15' }, count: 2500, sum: { visits: 1800 } },
];

const SAMPLE_WEB_ANALYTICS_REFERRERS = [
  { dimensions: { refererHost: '' }, count: 1500, sum: { visits: 1500 } },
  { dimensions: { refererHost: 'www.google.com' }, count: 950, sum: { visits: 950 } },
  { dimensions: { refererHost: 'example.com' }, count: 800, sum: { visits: 0 } },
  { dimensions: { refererHost: 'www.bing.com' }, count: 250, sum: { visits: 250 } },
];

const SAMPLE_WEB_ANALYTICS_REFERRERS_TODAY = [
  { dimensions: { refererHost: 'www.google.com' }, count: 700, sum: { visits: 650 } },
  { dimensions: { refererHost: '' }, count: 500, sum: { visits: 480 } },
];

const SAMPLE_WEB_ANALYTICS_REFERRERS_YESTERDAY = [
  { dimensions: { refererHost: '' }, count: 400, sum: { visits: 380 } },
  { dimensions: { refererHost: 'www.bing.com' }, count: 120, sum: { visits: 110 } },
];

const SAMPLE_WEB_ANALYTICS_GOOGLE_TODAY = [
  { dimensions: { refererHost: 'www.google.com' }, count: 700, sum: { visits: 650 } },
  { dimensions: { refererHost: 'www.google.co.uk' }, count: 45, sum: { visits: 40 } },
  { dimensions: { refererHost: 'com.google.android.googlequicksearchbox' }, count: 12, sum: { visits: 10 } },
  { dimensions: { refererHost: 'mail.google.com' }, count: 99, sum: { visits: 88 } },
];

const SAMPLE_WEB_ANALYTICS_GOOGLE_YESTERDAY = [
  { dimensions: { refererHost: 'www.google.com' }, count: 540, sum: { visits: 500 } },
  { dimensions: { refererHost: 'maps.google.com' }, count: 30, sum: { visits: 25 } },
];

const SAMPLE_WEB_ANALYTICS_GOOGLE_MTD = [
  { dimensions: { refererHost: 'www.google.com' }, count: 8400, sum: { visits: 7800 } },
  { dimensions: { refererHost: 'google.ca' }, count: 220, sum: { visits: 200 } },
  { dimensions: { refererHost: 'news.google.com' }, count: 500, sum: { visits: 450 } },
];

const SAMPLE_PAGES_PROJECTS = [
  {
    name: 'marketing-site',
    subdomain: 'marketing-site.pages.dev',
    production_branch: 'main',
    latest_deployment: {
      id: 'dep-1',
      environment: 'production',
      created_on: '2026-07-15T10:00:00.000Z',
      latest_stage: { status: 'success' },
      deployment_trigger: { metadata: { branch: 'main', commit_hash: 'abc1234' } },
    },
  },
  {
    name: 'docs',
    subdomain: 'docs.pages.dev',
    production_branch: 'main',
    latest_deployment: {
      id: 'dep-2',
      environment: 'production',
      created_on: '2026-07-14T08:00:00.000Z',
      latest_stage: { status: 'failure' },
      deployment_trigger: { metadata: { branch: 'main', commit_hash: 'def5678' } },
    },
  },
];

function makeHappyFetch({ onRequest } = {}) {
  return async (url, init) => {
    onRequest?.(url, init);
    if (url.endsWith('/graphql')) {
      const parsed = JSON.parse(init.body);
      if (parsed.query.includes('httpRequests1dGroups')) {
        return jsonResponse({
          data: { viewer: { zones: [{ httpRequests1dGroups: SAMPLE_TRAFFIC_GROUPS }] } },
        });
      }
      if (parsed.query.includes('firewallEventsAdaptiveGroups')) {
        return jsonResponse({
          data: {
            viewer: {
              zones: [
                {
                  firewallEventsAdaptiveGroups: SAMPLE_WAF_GROUPS,
                  topAsns: SAMPLE_WAF_ASNS,
                },
              ],
            },
          },
        });
      }
      if (parsed.query.includes('workersInvocationsAdaptive')) {
        return jsonResponse({
          data: {
            viewer: { accounts: [{ workersInvocationsAdaptive: SAMPLE_WORKERS_GROUPS }] },
          },
        });
      }
      if (parsed.query.includes('googleReferrersToday')) {
        return jsonResponse({
          data: {
            viewer: {
              accounts: [
                {
                  googleReferrersToday: SAMPLE_WEB_ANALYTICS_GOOGLE_TODAY,
                  googleReferrersYesterday: SAMPLE_WEB_ANALYTICS_GOOGLE_YESTERDAY,
                  googleReferrersMtd: SAMPLE_WEB_ANALYTICS_GOOGLE_MTD,
                },
              ],
            },
          },
        });
      }
      if (parsed.query.includes('rumPageloadEventsAdaptiveGroups')) {
        return jsonResponse({
          data: {
            viewer: {
              accounts: [
                {
                  daily: SAMPLE_WEB_ANALYTICS_DAILY,
                  todayTotals: [{ count: 2500, sum: { visits: 1800 } }],
                  yesterdayTotals: [{ count: 1200, sum: { visits: 900 } }],
                  mtdTotals: [{ count: 18500, sum: { visits: 13200 } }],
                  referrers: SAMPLE_WEB_ANALYTICS_REFERRERS,
                  referrersToday: SAMPLE_WEB_ANALYTICS_REFERRERS_TODAY,
                  referrersYesterday: SAMPLE_WEB_ANALYTICS_REFERRERS_YESTERDAY,
                },
              ],
            },
          },
        });
      }
    }
    if (url.includes('/pages/projects')) {
      return jsonResponse({ success: true, errors: [], result: SAMPLE_PAGES_PROJECTS });
    }
    return jsonResponse({ error: 'unexpected url' }, 404);
  };
}

test('SOURCE_KEY is cloudflare', () => {
  assert.equal(SOURCE_KEY, 'cloudflare');
});

test('happy path across all 5 sections (traffic, waf, webAnalytics, workers, pages)', async () => {
  const requests = [];
  const result = await fetchCloudflare(
    {
      apiToken: 'cf-token-test',
      zoneId: 'zone-123',
      accountId: 'acct-456',
      webAnalyticsHosts: ['example.com'],
      timeZone: 'UTC',
    },
    {
      fetchImpl: makeHappyFetch({ onRequest: (url, init) => requests.push({ url, init }) }),
      now: FIXED_NOW,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.fetchedAt, '2026-07-15T12:00:00.000Z');
  assert.equal(result.errors, null);
  assert.equal(requests.length, 6);
  for (const req of requests) {
    assert.equal(req.init.headers.Authorization, 'Bearer cf-token-test');
    assert.equal(req.init.headers.Accept, 'application/json');
  }

  // Traffic
  assert.equal(result.sections.traffic.ok, true);
  assert.equal(result.sections.traffic.totals.requests, 3000);
  assert.equal(result.sections.traffic.totals.cachedRequests, 2350);
  assert.equal(result.sections.traffic.totals.errors4xx, 95);
  assert.equal(result.sections.traffic.totals.errors5xx, 15);
  assert.equal(result.sections.traffic.today.requests, 2000);
  assert.equal(result.sections.traffic.today.cacheHitRatio, 0.8);
  assert.equal(result.sections.traffic.yesterday.requests, 1000);
  assert.equal(result.sections.traffic.daily.length, 2);
  assert.equal(result.sections.traffic.daily[0].date, '2026-07-14');

  // WAF
  assert.equal(result.sections.waf.ok, true);
  assert.equal(result.sections.waf.windowHours, 24);
  assert.equal(result.sections.waf.totalEvents, 195);
  assert.deepEqual(result.sections.waf.byAction, [
    { action: 'block', count: 150 },
    { action: 'managed_challenge', count: 45 },
  ]);
  assert.equal(result.sections.waf.bySource[0].source, 'firewallManaged');
  assert.equal(result.sections.waf.bySource[0].count, 120);
  assert.deepEqual(result.sections.waf.byRule, [
    {
      ruleId: 'rule-managed-1',
      description: 'Version Control - Information Disclosure',
      action: 'block',
      source: 'firewallManaged',
      count: 120,
    },
    {
      ruleId: 'rule-custom-1',
      description: 'Geography-based rule [Template]',
      action: 'managed_challenge',
      source: 'firewallCustom',
      count: 45,
    },
    {
      ruleId: 'rule-rl-1',
      description: 'rule-rl-1',
      action: 'block',
      source: 'rateLimit',
      count: 30,
    },
  ]);
  assert.deepEqual(result.sections.waf.topAsns, [
    {
      asn: 'Tencent Building, Kejizhongyi Avenue',
      country: 'SG',
      action: 'block',
      count: 95,
    },
    {
      asn: 'Amazon.com, Inc.',
      country: 'US',
      action: 'block',
      count: 30,
    },
  ]);

  // Web Analytics
  assert.equal(result.sections.webAnalytics.ok, true);
  assert.equal(result.sections.webAnalytics.windowDays, 28);
  assert.deepEqual(result.sections.webAnalytics.hosts, ['example.com']);
  assert.equal(result.sections.webAnalytics.todayDate, '2026-07-15');
  assert.equal(result.sections.webAnalytics.yesterdayDate, '2026-07-14');
  assert.deepEqual(result.sections.webAnalytics.mtdPeriod, {
    startDate: '2026-07-01',
    endDate: '2026-07-15',
  });
  assert.deepEqual(result.sections.webAnalytics.totals, { visits: 2700, pageViews: 3700 });
  assert.deepEqual(result.sections.webAnalytics.today, { visits: 1800, pageViews: 2500 });
  assert.deepEqual(result.sections.webAnalytics.yesterday, { visits: 900, pageViews: 1200 });
  assert.deepEqual(result.sections.webAnalytics.mtd, { visits: 13200, pageViews: 18500 });
  assert.deepEqual(result.sections.webAnalytics.googleSearch, {
    today: { visits: 700, pageViews: 757 },
    yesterday: { visits: 500, pageViews: 540 },
    mtd: { visits: 8000, pageViews: 8620 },
  });
  assert.equal(result.sections.webAnalytics.daily.length, 2);
  assert.deepEqual(result.sections.webAnalytics.referrers, [
    { host: '(direct)', visits: 1500, pageViews: 1500 },
    { host: 'www.google.com', visits: 950, pageViews: 950 },
    { host: 'www.bing.com', visits: 250, pageViews: 250 },
  ]);
  assert.deepEqual(result.sections.webAnalytics.todayReferrers, [
    { host: 'www.google.com', visits: 650, pageViews: 700 },
    { host: '(direct)', visits: 480, pageViews: 500 },
  ]);
  assert.deepEqual(result.sections.webAnalytics.yesterdayReferrers, [
    { host: '(direct)', visits: 380, pageViews: 400 },
    { host: 'www.bing.com', visits: 110, pageViews: 120 },
  ]);

  const rumReq = requests.find(
    (req) =>
      req.url.endsWith('/graphql') &&
      JSON.parse(req.init.body).query.includes('todayTotals'),
  );
  const rumVars = JSON.parse(rumReq.init.body).variables;
  assert.equal(rumVars.todaySince, '2026-07-15T00:00:00.000Z');
  assert.equal(rumVars.todayUntil, '2026-07-15T12:00:00.000Z');
  assert.equal(rumVars.yesterdaySince, '2026-07-14T00:00:00.000Z');
  assert.equal(rumVars.yesterdayUntil, '2026-07-14T23:59:59.999Z');
  assert.equal(rumVars.mtdSince, '2026-07-01T00:00:00.000Z');

  // Workers
  assert.equal(result.sections.workers.ok, true);
  assert.equal(result.sections.workers.windowDays, 7);
  assert.equal(result.sections.workers.totals.requests, 14000);
  assert.equal(result.sections.workers.totals.errors, 24);
  assert.equal(result.sections.workers.totals.subrequests, 5000);
  assert.equal(result.sections.workers.scripts.length, 2);
  assert.equal(result.sections.workers.scripts[0].scriptName, 'api-edge');
  assert.equal(result.sections.workers.scripts[0].requests, 12000);
  assert.equal(result.sections.workers.scripts[0].cpuTimeP99Ms, 6.5);
  assert.equal(result.sections.workers.scripts[1].cpuTimeP99Ms, 1.5);
  assert.equal(result.sections.workers.daily.length, 2);

  // Pages
  assert.equal(result.sections.pages.ok, true);
  assert.equal(result.sections.pages.totalProjects, 2);
  assert.equal(result.sections.pages.projects[0].name, 'marketing-site');
  assert.equal(result.sections.pages.projects[0].latestDeployment.status, 'success');
  assert.equal(result.sections.pages.projects[1].name, 'docs');
  assert.equal(result.sections.pages.projects[1].latestDeployment.status, 'failure');
});

test('zone-only config omits webAnalytics, workers, and pages', async () => {
  const result = await fetchCloudflare(
    { apiToken: 'cf-token', zoneId: 'zone-123' },
    { fetchImpl: makeHappyFetch(), now: FIXED_NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.sections.traffic.ok, true);
  assert.equal(result.sections.waf.ok, true);
  assert.equal('webAnalytics' in result.sections, false);
  assert.equal('workers' in result.sections, false);
  assert.equal('pages' in result.sections, false);
});

test('account-only config omits traffic and waf', async () => {
  const result = await fetchCloudflare(
    { apiToken: 'cf-token', accountId: 'acct-456' },
    { fetchImpl: makeHappyFetch(), now: FIXED_NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.sections.webAnalytics.ok, true);
  assert.equal(result.sections.workers.ok, true);
  assert.equal(result.sections.pages.ok, true);
  assert.equal('traffic' in result.sections, false);
  assert.equal('waf' in result.sections, false);
});

test('partial failure: GraphQL permission error on waf degrades only waf', async () => {
  const baseFetch = makeHappyFetch();
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/graphql') && JSON.parse(init.body).query.includes('firewallEventsAdaptiveGroups')) {
      return jsonResponse({
        data: null,
        errors: [{ message: 'does not have permission to access firewallEventsAdaptiveGroups' }],
      });
    }
    return baseFetch(url, init);
  };

  const result = await fetchCloudflare(
    { apiToken: 'cf-token', zoneId: 'zone-123', accountId: 'acct-456' },
    { fetchImpl, now: FIXED_NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.sections.traffic.ok, true);
  assert.equal(result.sections.workers.ok, true);
  assert.equal(result.sections.pages.ok, true);
  assert.equal(result.sections.waf.ok, false);
  assert.match(result.sections.waf.error, /permission/i);
  assert.ok(result.errors?.waf);
  assert.equal(Object.keys(result.errors).length, 1);
});

test('total failure: HTTP 401 or network error returns ok: false without throwing', async () => {
  const httpFail = await fetchCloudflare(
    { apiToken: 'bad-token', zoneId: 'zone-123' },
    {
      fetchImpl: async () => jsonResponse({ errors: [{ message: 'Invalid access token' }] }, 401),
      now: FIXED_NOW,
    },
  );

  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.sections.traffic.ok, false);
  assert.match(httpFail.sections.traffic.error, /HTTP 401/);
  assert.match(httpFail.sections.traffic.error, /Invalid access token/);
  assert.equal(httpFail.sections.waf.ok, false);
  assert.ok(httpFail.errors?.traffic);
  assert.ok(httpFail.errors?.waf);

  const networkFail = await fetchCloudflare(
    { apiToken: 'cf-token', accountId: 'acct-456' },
    {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      now: FIXED_NOW,
    },
  );

  assert.equal(networkFail.ok, false);
  assert.equal(networkFail.sections.workers.ok, false);
  assert.match(networkFail.sections.workers.error, /ECONNREFUSED/);
  assert.equal(networkFail.sections.pages.ok, false);
});

test('missing required config throws a clear config error', async () => {
  await assert.rejects(
    () => fetchCloudflare({ zoneId: 'zone-123' }, { fetchImpl: makeHappyFetch() }),
    /apiToken/,
  );

  await assert.rejects(
    () => fetchCloudflare({ apiToken: 'cf-token' }, { fetchImpl: makeHappyFetch() }),
    /zoneId or accountId/,
  );
});

test('CLOUDFLARE_PAGES_PROJECTS filters case-insensitively and default caps at 10', async () => {
  const manyProjects = Array.from({ length: 12 }, (_, idx) => ({
    name: `Project-${idx + 1}`,
    subdomain: `project-${idx + 1}.pages.dev`,
    production_branch: 'main',
    latest_deployment: {
      id: `dep-${idx + 1}`,
      environment: 'production',
      created_on: new Date(Date.UTC(2026, 6, idx + 1)).toISOString(),
      latest_stage: { status: 'success' },
      deployment_trigger: { metadata: { branch: 'main', commit_hash: `hash${idx}` } },
    },
  }));

  const capped = shapePages(manyProjects);
  assert.equal(capped.totalProjects, 12);
  assert.equal(capped.projects.length, 10);
  assert.equal(capped.projects[0].name, 'Project-12', 'most recently deployed first');

  const filtered = shapePages(manyProjects, { filterProjects: ['project-2', 'PROJECT-5'] });
  assert.equal(filtered.totalProjects, 2);
  assert.deepEqual(
    filtered.projects.map((p) => p.name),
    ['Project-5', 'Project-2'],
  );

  const viaFetch = await fetchCloudflare(
    { apiToken: 'cf-token', accountId: 'acct-456', pagesProjects: ['DOCS'] },
    { fetchImpl: makeHappyFetch(), now: FIXED_NOW },
  );
  assert.equal(viaFetch.sections.pages.ok, true);
  assert.equal(viaFetch.sections.pages.totalProjects, 1);
  assert.equal(viaFetch.sections.pages.projects[0].name, 'docs');
});

test('pure shaping helpers handle empty inputs cleanly', () => {
  const emptyTraffic = shapeTraffic([], { todayDate: '2026-07-15', yesterdayDate: '2026-07-14' });
  assert.equal(emptyTraffic.totals.requests, 0);
  assert.equal(emptyTraffic.totals.cacheHitRatio, 0);
  assert.equal(emptyTraffic.today, null);
  assert.equal(emptyTraffic.yesterday, null);
  assert.deepEqual(emptyTraffic.daily, []);

  const emptyWaf = shapeWaf([]);
  assert.equal(emptyWaf.totalEvents, 0);
  assert.deepEqual(emptyWaf.byAction, []);
  assert.deepEqual(emptyWaf.bySource, []);
  assert.deepEqual(emptyWaf.byRule, []);
  assert.deepEqual(emptyWaf.topAsns, []);

  const emptyWorkers = shapeWorkers([]);
  assert.equal(emptyWorkers.totals.requests, 0);
  assert.equal(emptyWorkers.totals.errorRate, 0);
  assert.deepEqual(emptyWorkers.scripts, []);
  assert.deepEqual(emptyWorkers.daily, []);

  const emptyWebAnalytics = shapeWebAnalytics({}, { todayDate: '2026-07-15', yesterdayDate: '2026-07-14' });
  assert.deepEqual(emptyWebAnalytics.totals, { visits: 0, pageViews: 0 });
  assert.equal(emptyWebAnalytics.today, null);
  assert.equal(emptyWebAnalytics.yesterday, null);
  assert.deepEqual(emptyWebAnalytics.daily, []);
  assert.deepEqual(emptyWebAnalytics.referrers, []);
  assert.deepEqual(emptyWebAnalytics.todayReferrers, []);
  assert.deepEqual(emptyWebAnalytics.yesterdayReferrers, []);
});

test('cloudflareConfigFromApp reads env credentials and appConfig fallbacks', () => {
  const cfg = cloudflareConfigFromApp(
    {
      siteUrl: 'https://Example.com/path',
      timeZone: 'America/New_York',
      sources: {
        cloudflare: {
          config: { zoneId: 'z-from-app', accountId: null, pagesProjects: ['site-a'] },
        },
      },
    },
    {
      CLOUDFLARE_API_TOKEN: 'tok-1',
      CLOUDFLARE_ACCOUNT_ID: 'acct-from-env',
      CLOUDFLARE_PAGES_PROJECTS: 'site-b, site-c',
    },
  );

  assert.equal(cfg.apiToken, 'tok-1');
  assert.equal(cfg.zoneId, 'z-from-app');
  assert.equal(cfg.accountId, 'acct-from-env');
  assert.deepEqual(cfg.pagesProjects, ['site-b', 'site-c']);
  assert.deepEqual(cfg.webAnalyticsHosts, ['example.com']);
  assert.equal(cfg.timeZone, 'America/New_York');

  const explicit = cloudflareConfigFromApp(
    { siteUrl: 'https://example.com' },
    {
      CLOUDFLARE_API_TOKEN: 'tok-1',
      CLOUDFLARE_ACCOUNT_ID: 'acct-1',
      CLOUDFLARE_WEB_ANALYTICS_HOST: 'app.example.com, docs.example.com',
    },
  );
  assert.deepEqual(explicit.webAnalyticsHosts, ['app.example.com', 'docs.example.com']);
});

test('isGoogleSearchReferrerHost matches Google Search domains and excludes non-search Google apps', () => {
  for (const host of [
    'google.com',
    'www.google.com',
    'm.google.com',
    'www.google.co.uk',
    'www.google.com.au',
    'google.ca',
    'com.google.android.googlequicksearchbox',
  ]) {
    assert.equal(isGoogleSearchReferrerHost(host), true, `expected ${host} to match`);
  }
  for (const host of [
    '',
    null,
    'mail.google.com',
    'maps.google.com',
    'news.google.com',
    'docs.google.com',
    'translate.google.com',
    'lens.google.com',
    'www.bing.com',
    'notgoogle.com',
  ]) {
    assert.equal(isGoogleSearchReferrerHost(host), false, `expected ${host} not to match`);
  }
});

test('Web Analytics uses local-timezone UTC bounds and degrades gracefully if Google query fails', async () => {
  const requests = [];
  const baseFetch = makeHappyFetch({ onRequest: (url, init) => requests.push({ url, init }) });
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/graphql') && JSON.parse(init.body).query.includes('googleReferrersToday')) {
      requests.push({ url, init });
      return jsonResponse({ data: null, errors: [{ message: 'google query failed' }] });
    }
    return baseFetch(url, init);
  };

  // 2026-07-15T12:00:00Z is 08:00 EDT (UTC-4) in America/New_York
  const result = await fetchCloudflare(
    {
      apiToken: 'cf-token',
      accountId: 'acct-456',
      timeZone: 'America/New_York',
    },
    { fetchImpl, now: FIXED_NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.sections.webAnalytics.ok, true);
  // Falls back to referrersToday/referrersYesterday when dedicated Google query fails.
  assert.deepEqual(result.sections.webAnalytics.googleSearch, {
    today: { visits: 650, pageViews: 700 },
    yesterday: { visits: 0, pageViews: 0 },
    mtd: null,
  });

  const rumReq = requests.find(
    (req) => req.url.endsWith('/graphql') && JSON.parse(req.init.body).query.includes('todayTotals'),
  );
  const rumVars = JSON.parse(rumReq.init.body).variables;
  assert.equal(rumVars.todaySince, '2026-07-15T04:00:00.000Z');
  assert.equal(rumVars.todayUntil, '2026-07-15T12:00:00.000Z');
  assert.equal(rumVars.yesterdaySince, '2026-07-14T04:00:00.000Z');
  assert.equal(rumVars.yesterdayUntil, '2026-07-15T03:59:59.999Z');
  assert.equal(rumVars.mtdSince, '2026-07-01T04:00:00.000Z');
});
