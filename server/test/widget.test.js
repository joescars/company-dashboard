import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-widget-'));
process.env.DATA_DIR = dataDir;
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/app.js');
const { runMigrations, saveSnapshot } = await import('../src/lib/db.js');
const { buildWidgetSummary } = await import('../src/lib/widget-summary.js');

runMigrations();

const TEST_CONFIG = {
  companyName: 'Acme Corp',
  siteUrl: 'https://acme.example',
  logoUrl: null,
  timeZone: 'America/New_York',
  theme: { accent: '#1a73e8' },
  sources: {
    ga4: { enabled: true, config: { propertyId: '123' } },
    searchConsole: { enabled: true, config: { siteUrl: 'sc-domain:acme.example' } },
    adsense: { enabled: true, config: { accountId: 'pub-123' } },
    azure: { enabled: true, config: { subscriptionId: 'sub-1', resourceIds: ['/r/1'] } },
    openrouter: { enabled: true, config: { hasManagementKey: true } },
    simpleAnalytics: { enabled: false, config: {} },
    cloudflare: { enabled: false, config: {} },
  },
};

const app = createApp({ config: TEST_CONFIG, sessionSecret: 'test-secret' });

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

test.after(() => {
  delete process.env.WIDGET_API_TOKEN;
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('GET /api/widget/summary returns 503 when WIDGET_API_TOKEN is unset', async () => {
  delete process.env.WIDGET_API_TOKEN;
  const res = await fetch(`${base}/api/widget/summary`);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'widget_not_configured');
});

test('GET /api/widget/summary rejects missing or wrong bearer tokens with 401', async () => {
  process.env.WIDGET_API_TOKEN = 'super-secret-widget-token';

  const noHeader = await fetch(`${base}/api/widget/summary`);
  assert.equal(noHeader.status, 401);
  assert.match(noHeader.headers.get('www-authenticate') || '', /Bearer/i);
  assert.equal((await noHeader.json()).error, 'invalid_widget_token');

  const wrongToken = await fetch(`${base}/api/widget/summary`, {
    headers: { authorization: 'Bearer wrong-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.equal((await wrongToken.json()).error, 'invalid_widget_token');
});

test('WIDGET_API_TOKEN does not grant access to OAuth-protected routes', async () => {
  process.env.WIDGET_API_TOKEN = 'super-secret-widget-token';

  const sourcesRes = await fetch(`${base}/api/sources/ga4`, {
    headers: { authorization: 'Bearer super-secret-widget-token' },
  });
  assert.equal(sourcesRes.status, 401);
  assert.equal((await sourcesRes.json()).error, 'authentication_required');

  const adminRes = await fetch(`${base}/api/admin/env`, {
    headers: { authorization: 'Bearer super-secret-widget-token' },
  });
  assert.equal(adminRes.status, 401);
  assert.equal((await adminRes.json()).error, 'authentication_required');
});

test('GET /api/widget/summary returns headline stats, pace, and Net MTD from cached snapshots', async () => {
  process.env.WIDGET_API_TOKEN = 'super-secret-widget-token';

  const nowIso = '2026-12-24T15:00:00.000Z';
  const yestIso = '2026-12-23T15:00:00.000Z';

  // Store yesterday same-time snapshots
  saveSnapshot(
    null,
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 800, screenPageViews: 2000 },
          yesterday: { totalUsers: 900, screenPageViews: 2200 },
        },
      },
    },
    { fetchedAt: yestIso },
  );

  saveSnapshot(
    null,
    'adsense',
    {
      sections: {
        daily: {
          ok: true,
          currency: 'USD',
          todayDate: '2026-12-23',
          today: { estimatedEarnings: 10 },
          yesterday: { estimatedEarnings: 15 },
        },
      },
    },
    { fetchedAt: yestIso },
  );

  // Store latest snapshots
  saveSnapshot(
    null,
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 1000, screenPageViews: 2500 },
          yesterday: { totalUsers: 1000, screenPageViews: 3000 },
          mtd: { totalUsers: 24500, screenPageViews: 61200 },
        },
      },
    },
    { fetchedAt: nowIso },
  );

  saveSnapshot(
    null,
    'searchConsole',
    {
      daily: {
        todayDate: '2026-12-24',
        today: { clicks: 420 },
        yesterday: { clicks: 500 },
      },
      mtd: { clicks: 11800, ctr: 0.042, position: 8.4 },
    },
    { fetchedAt: nowIso },
  );

  saveSnapshot(
    null,
    'adsense',
    {
      sections: {
        daily: {
          ok: true,
          currency: 'USD',
          todayDate: '2026-12-24',
          today: { estimatedEarnings: 12.5 },
          yesterday: { estimatedEarnings: 20 },
        },
        mtd: {
          ok: true,
          currency: 'USD',
          estimatedEarnings: 250,
          startDate: '2026-12-01',
          endDate: '2026-12-24',
        },
      },
    },
    { fetchedAt: nowIso },
  );

  saveSnapshot(
    null,
    'azure',
    {
      sections: {
        cost: { ok: true, total: 35, currency: 'USD' },
      },
    },
    { fetchedAt: nowIso },
  );

  saveSnapshot(
    null,
    'openrouter',
    {
      sections: {
        key: { ok: true, usage: 15, usageMonthly: 15 },
      },
    },
    { fetchedAt: nowIso },
  );

  const res = await fetch(`${base}/api/widget/summary`, {
    headers: { authorization: 'Bearer super-secret-widget-token' },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const body = await res.json();
  assert.equal(body.companyName, 'Acme Corp');
  assert.equal(body.accent, '#1a73e8');
  assert.equal(body.updatedAt, nowIso);
  assert.equal(body.items.length, 5);

  const visitors = body.items.find((item) => item.key === 'visitors');
  assert.equal(visitors.value, '1,000');
  assert.equal(visitors.progress.text, '100%');
  assert.equal(visitors.pace.direction, 'up');
  assert.equal(visitors.pace.deltaText, '▲ 25%');
  assert.equal(visitors.mtd.value, '24.5K');

  const adRev = body.items.find((item) => item.key === 'adRevenue');
  assert.equal(adRev.value, '$12.50');
  assert.equal(adRev.pace.deltaText, '▲ 25%');
  assert.equal(adRev.mtd.value, '$250.00');

  const aiSpend = body.items.find((item) => item.key === 'aiSpend');
  assert.equal(aiSpend.value, '$50.00');
  assert.equal(aiSpend.hint, 'Azure + OpenRouter');
  assert.equal(aiSpend.mtd.value, '$50.00');

  // Azure ($35) is excluded from Net MTD; only OpenRouter ($15) is subtracted from AdSense ($250).
  assert.equal(body.month.net.value, '+$235.00');
  assert.equal(body.month.net.breakdown, 'Ad rev $250.00 − OpenRouter $15.00');
  assert.equal(body.month.net.negative, false);
});

test('buildWidgetSummary computes EOM projections only on day 3+ and supports 7d baseline', () => {
  const baseSnapshots = {
    ga4: {
      data: {
        sections: {
          daily: {
            ok: true,
            today: { totalUsers: 1200, screenPageViews: 3000 },
            yesterday: { totalUsers: 1000, screenPageViews: 2500 },
          },
        },
      },
      sameTimeYesterday: {
        fetchedAt: '2026-12-09T15:00:00.000Z',
        payload: {
          sections: {
            daily: { ok: true, today: { totalUsers: 1000, screenPageViews: 2500 } },
          },
        },
      },
      sameTimeLastWeek: {
        fetchedAt: '2026-12-03T15:00:00.000Z',
        payload: {
          sections: {
            daily: { ok: true, today: { totalUsers: 800, screenPageViews: 2000 } },
          },
        },
      },
    },
    adsense: {
      data: {
        sections: {
          mtd: { ok: true, currency: 'USD', estimatedEarnings: 100 },
        },
      },
    },
    openrouter: {
      data: {
        sections: {
          key: { ok: true, usage: 10, usageMonthly: 10 },
        },
      },
    },
  };

  // Days 1 and 2 must return projected: null.
  const day1 = buildWidgetSummary(TEST_CONFIG, baseSnapshots, {
    now: new Date('2026-12-01T15:00:00.000Z'),
  });
  assert.equal(day1.month.projected, null);

  const day2 = buildWidgetSummary(TEST_CONFIG, baseSnapshots, {
    now: new Date('2026-12-02T15:00:00.000Z'),
  });
  assert.equal(day2.month.projected, null);

  // Day 10 of 31 -> multiplier = 31 / 10 = 3.1.
  const day10 = buildWidgetSummary(TEST_CONFIG, baseSnapshots, {
    now: new Date('2026-12-10T15:00:00.000Z'),
    baseline: '7d',
  });
  assert.equal(day10.baseline, '7d');
  assert.deepEqual(day10.month.projected, {
    adRevenue: 310,
    openrouter: 31,
    net: 279,
  });

  // 7d baseline compares 1200 vs 800 (+50%) rather than 1000 (+20%).
  const visitors7d = day10.items.find((item) => item.key === 'visitors');
  assert.equal(visitors7d.pace.deltaText, '▲ 50%');
});

test('GET /api/widget/summary honors ?baseline=7d query parameter', async () => {
  process.env.WIDGET_API_TOKEN = 'super-secret-widget-token';

  const nowIso = '2026-12-24T15:00:00.000Z';
  const lastWeekIso = '2026-12-17T15:00:00.000Z';

  saveSnapshot(
    null,
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 500, screenPageViews: 1250 },
          yesterday: { totalUsers: 600, screenPageViews: 1500 },
        },
      },
    },
    { fetchedAt: lastWeekIso },
  );

  const res = await fetch(`${base}/api/widget/summary?baseline=7d`, {
    headers: { authorization: 'Bearer super-secret-widget-token' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.baseline, '7d');
  const visitors = body.items.find((item) => item.key === 'visitors');
  // Latest snapshot from earlier test has 1000 users vs 500 users 7d ago => +100%.
  assert.equal(visitors.pace.deltaText, '▲ 100%');
});

test('GET /api/widget/script requires auth and serves iphone-widget.js with ETag / 304 support', async () => {
  process.env.WIDGET_API_TOKEN = 'super-secret-widget-token';

  const unauth = await fetch(`${base}/api/widget/script`);
  assert.equal(unauth.status, 401);

  const res = await fetch(`${base}/api/widget/script`, {
    headers: { authorization: 'Bearer super-secret-widget-token' },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/javascript/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const etag = res.headers.get('etag');
  assert.ok(etag && etag.startsWith('"'));

  const body = await res.text();
  assert.match(body, /function buildWidget\(/);
  assert.match(body, /__WIDGET_OVERRIDE__/);

  const notModified = await fetch(`${base}/api/widget/script`, {
    headers: {
      authorization: 'Bearer super-secret-widget-token',
      'if-none-match': etag,
    },
  });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');
});

test('buildWidgetSummary prefers Cloudflare Web Analytics for Visitors, Page views, and Google referrals (Today + MTD)', () => {
  const cfConfig = {
    ...TEST_CONFIG,
    sources: {
      ...TEST_CONFIG.sources,
      cloudflare: { enabled: true, config: { accountId: 'acct-1' } },
    },
  };

  const summary = buildWidgetSummary(
    cfConfig,
    {
      cloudflare: {
        fetchedAt: '2026-12-24T15:00:00.000Z',
        data: {
          sections: {
            webAnalytics: {
              ok: true,
              todayDate: '2026-12-24',
              yesterdayDate: '2026-12-23',
              mtdPeriod: { startDate: '2026-12-01', endDate: '2026-12-24' },
              today: { visits: 1500, pageViews: 3600 },
              yesterday: { visits: 2000, pageViews: 4800 },
              mtd: { visits: 32000, pageViews: 78500 },
              googleSearch: {
                today: { visits: 600, pageViews: 720 },
                yesterday: { visits: 800, pageViews: 950 },
                mtd: { visits: 14200, pageViews: 17100 },
              },
            },
          },
        },
        sameTimeYesterday: {
          fetchedAt: '2026-12-23T15:00:00.000Z',
          payload: {
            sections: {
              webAnalytics: {
                ok: true,
                todayDate: '2026-12-23',
                today: { visits: 1000, pageViews: 3000 },
                googleSearch: {
                  today: { visits: 500, pageViews: 600 },
                },
              },
            },
          },
        },
      },
      // GA4 and GSC also present to confirm Cloudflare takes precedence.
      ga4: {
        fetchedAt: '2026-12-24T15:00:00.000Z',
        data: {
          sections: {
            daily: {
              ok: true,
              today: { totalUsers: 999, screenPageViews: 1999 },
              yesterday: { totalUsers: 999, screenPageViews: 1999 },
              mtd: { totalUsers: 9999, screenPageViews: 19999 },
            },
          },
        },
      },
      searchConsole: {
        fetchedAt: '2026-12-24T15:00:00.000Z',
        data: {
          daily: {
            todayDate: '2026-12-24',
            today: { clicks: 123 },
            yesterday: { clicks: 456 },
          },
          mtd: { clicks: 4567, ctr: 0.04, position: 7.2 },
        },
      },
    },
    { now: new Date('2026-12-24T15:00:00.000Z') },
  );

  const visitors = summary.items.find((item) => item.key === 'visitors');
  assert.equal(visitors.fullLabel, 'Visitors today');
  assert.equal(visitors.value, '1,500');
  assert.equal(visitors.pace.deltaText, '▲ 50%');
  assert.equal(visitors.mtd.value, '32K');
  assert.match(visitors.mtd.tooltip, /Cloudflare Web Analytics/);

  const pageviews = summary.items.find((item) => item.key === 'pageviews');
  assert.equal(pageviews.fullLabel, 'Page views today');
  assert.equal(pageviews.value, '3,600');
  assert.equal(pageviews.pace.deltaText, '▲ 20%');
  assert.equal(pageviews.mtd.value, '78.5K');

  const clicks = summary.items.find((item) => item.key === 'clicks');
  assert.equal(clicks.label, 'Google');
  assert.equal(clicks.fullLabel, 'Google referrals today');
  assert.equal(clicks.value, '600');
  assert.equal(clicks.pace.deltaText, '▲ 20%');
  assert.equal(clicks.mtd.value, '14.2K');
  assert.match(clicks.mtd.tooltip, /Google Search referrals/);
});
