import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Registry-level tests for the three sources wired in this change: ga4,
 * adsense and simpleAnalytics.
 *
 * The fetchers themselves are unit-tested next to their modules
 * (sources-ga4.test.js, sources-simpleanalytics.test.js,
 * sources-adsense.test.js). What is proven here is the part that only exists
 * once the source is in the router's registry: the endpoint resolves, the
 * enablement flag is driven by the right environment variables, and a
 * credentialed-but-unfetched source reports an empty snapshot instead of
 * exploding.
 *
 * Everything runs against the real router with a signed-in session shim and
 * the real CSRF middleware. No network is touched: nothing calls refresh.
 */

const httpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-registry-'));
process.env.DATA_DIR = httpDataDir;
process.env.NODE_ENV = 'test';

const { loadConfig } = await import('../src/lib/config.js');
const { csrfProtection } = await import('../src/middleware/auth.js');
const { sourcesRouter } = await import('../src/routes/sources.js');
const { widgetRouter } = await import('../src/routes/widget.js');
const { getDb, runMigrations, saveSnapshot, upsertDailyRollup } = await import('../src/lib/db.js');
const express = (await import('express')).default;

runMigrations(getDb());

/** Load config with a temporary env overlay, then restore the environment. */
function configWithEnv(envVars = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(envVars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const config = loadConfig();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return config;
}

function signedInSourcesApp(config) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { user: { email: 'tester@example.com' }, csrfToken: 'test-csrf-token' };
    next();
  });
  app.use('/api', csrfProtection());
  app.use('/api/sources', sourcesRouter(config));
  return app;
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function withApp(config, run) {
  const { server, base } = await listen(signedInSourcesApp(config));
  try {
    return await run(base);
  } finally {
    server.close();
  }
}

test.after(async () => {
  const { closeDb } = await import('../src/lib/db.js');
  closeDb();
  fs.rmSync(httpDataDir, { recursive: true, force: true });
});

const NEW_SOURCES = [
  {
    key: 'ga4',
    label: 'Google Analytics 4',
    identifierEnv: { GA4_PROPERTY_ID: '123456789' },
    credentialEnv: 'GOOGLE_SERVICE_ACCOUNT_JSON_BASE64',
    disabledHint: 'Google Analytics 4 is not enabled',
  },
  {
    key: 'adsense',
    label: 'AdSense',
    identifierEnv: { ADSENSE_ACCOUNT_ID: 'pub-1234567890123456' },
    credentialEnv: 'GOOGLE_SERVICE_ACCOUNT_JSON_BASE64',
    disabledHint: 'AdSense is not enabled',
  },
  {
    key: 'simpleAnalytics',
    label: 'Simple Analytics',
    identifierEnv: { SIMPLE_ANALYTICS_SITE: 'example.com' },
    credentialEnv: 'SIMPLE_ANALYTICS_API_KEY',
    disabledHint: 'Simple Analytics is not enabled',
  },
  {
    key: 'cloudflare',
    label: 'Cloudflare',
    identifierEnv: { CLOUDFLARE_ZONE_ID: 'zone-123' },
    credentialEnv: 'CLOUDFLARE_API_TOKEN',
    disabledHint: 'Cloudflare is not enabled',
  },
];

// Clear every credential these tests care about so results do not depend on a
// developer's shell.
const NEUTRAL = {
  GOOGLE_SERVICE_ACCOUNT_JSON_BASE64: undefined,
  GA4_PROPERTY_ID: undefined,
  ADSENSE_ACCOUNT_ID: undefined,
  SIMPLE_ANALYTICS_SITE: undefined,
  SIMPLE_ANALYTICS_API_KEY: undefined,
  CLOUDFLARE_API_TOKEN: undefined,
  CLOUDFLARE_ZONE_ID: undefined,
  CLOUDFLARE_ACCOUNT_ID: undefined,
  CLOUDFLARE_PAGES_PROJECTS: undefined,
};

for (const source of NEW_SOURCES) {
  test(`GET /api/sources/${source.key} resolves once registered`, async () => {
    const config = configWithEnv(NEUTRAL);
    const body = await withApp(config, async (base) => {
      const response = await fetch(`${base}/api/sources/${source.key}`);
      assert.equal(response.status, 200);
      return response.json();
    });

    assert.equal(body.source, source.key);
    assert.equal(body.enabled, false);
    assert.equal(body.snapshot, null);
    assert.equal(body.data, null);
    assert.equal(body.fetchedAt, null);
    // health is always a full object, never null.
    assert.deepEqual(Object.keys(body.health).sort(), [
      'lastError',
      'lastErrorAt',
      'lastSuccessAt',
      'ok',
    ]);
  });

  test(`${source.key} reports enabled when its credential and identifier are set`, async () => {
    const config = configWithEnv({
      ...NEUTRAL,
      ...source.identifierEnv,
      [source.credentialEnv]: 'fake-credential-value',
    });
    const body = await withApp(config, async (base) => {
      const response = await fetch(`${base}/api/sources/${source.key}`);
      return response.json();
    });

    assert.equal(body.enabled, true);
  });

  test(`${source.key} needs the identifier, not just the credential`, async () => {
    const config = configWithEnv({
      ...NEUTRAL,
      [source.credentialEnv]: 'fake-credential-value',
    });
    const body = await withApp(config, async (base) => {
      const response = await fetch(`${base}/api/sources/${source.key}`);
      return response.json();
    });

    assert.equal(body.enabled, false);
  });

  test(`POST /api/sources/${source.key}/refresh is 503 while disabled`, async () => {
    const config = configWithEnv(NEUTRAL);
    const body = await withApp(config, async (base) => {
      const response = await fetch(`${base}/api/sources/${source.key}/refresh`, {
        method: 'POST',
        headers: { 'x-csrf-token': 'test-csrf-token' },
      });
      assert.equal(response.status, 503);
      return response.json();
    });

    assert.equal(body.error, 'source_not_configured');
    assert.match(body.message, new RegExp(source.disabledHint));
  });
}

test('an unknown source is still 404, not a silent 500', async () => {
  const config = configWithEnv(NEUTRAL);
  const body = await withApp(config, async (base) => {
    const response = await fetch(`${base}/api/sources/notasource`);
    assert.equal(response.status, 404);
    return response.json();
  });
  assert.equal(body.error, 'unknown_source');
});

test('GET /api/sources/:source attaches sameTimeYesterday from ~24h before the latest snapshot', async () => {
  const db = getDb();
  saveSnapshot(db, 'adsense', { ok: true, amount: 2.2 }, { fetchedAt: '2026-07-01T14:05:00.000Z' });
  saveSnapshot(db, 'adsense', { ok: true, amount: 3.0 }, { fetchedAt: '2026-07-02T14:00:00.000Z' });

  const config = configWithEnv(NEUTRAL);
  const body = await withApp(config, async (base) => {
    const response = await fetch(`${base}/api/sources/adsense`);
    assert.equal(response.status, 200);
    return response.json();
  });

  assert.deepEqual(body.data, { ok: true, amount: 3.0 });
  assert.ok(body.sameTimeYesterday, 'sameTimeYesterday is populated');
  assert.equal(body.sameTimeYesterday.fetchedAt, '2026-07-01T14:05:00.000Z');
  assert.deepEqual(body.sameTimeYesterday.payload, { ok: true, amount: 2.2 });
});

test('GET /api/sources/:source attaches sameTimeLastWeek from ~7d before the latest snapshot', async () => {
  const db = getDb();
  saveSnapshot(db, 'adsense', { ok: true, amount: 1.4 }, { fetchedAt: '2026-06-25T14:15:00.000Z' });
  saveSnapshot(db, 'adsense', { ok: true, amount: 2.2 }, { fetchedAt: '2026-07-01T14:05:00.000Z' });
  saveSnapshot(db, 'adsense', { ok: true, amount: 3.0 }, { fetchedAt: '2026-07-02T14:00:00.000Z' });

  const config = configWithEnv(NEUTRAL);
  const body = await withApp(config, async (base) => {
    const response = await fetch(`${base}/api/sources/adsense`);
    assert.equal(response.status, 200);
    return response.json();
  });

  assert.ok(body.sameTimeLastWeek, 'sameTimeLastWeek is populated');
  assert.equal(body.sameTimeLastWeek.fetchedAt, '2026-06-25T14:15:00.000Z');
  assert.deepEqual(body.sameTimeLastWeek.payload, { ok: true, amount: 1.4 });
});

test('GET /api/sources/history merges daily_rollups and clamps days to 7..365', async () => {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 2);
  const twoDaysAgo = d.toISOString().slice(0, 10);

  upsertDailyRollup(db, twoDaysAgo, 'ga4', { totalUsers: 400, sessions: 500, screenPageViews: 1200 });
  upsertDailyRollup(db, twoDaysAgo, 'simpleAnalytics', { visitors: 380, pageviews: 1100 });
  upsertDailyRollup(db, twoDaysAgo, 'searchConsole', { clicks: 90, impressions: 1800, ctr: 0.05, position: 7.2 });
  upsertDailyRollup(db, twoDaysAgo, 'adsense', { estimatedEarnings: 8.75, pageViews: 1150, impressions: 2200, clicks: 5, rpm: 7.6 });
  upsertDailyRollup(db, twoDaysAgo, 'openrouter', { usage: 1.25 });
  upsertDailyRollup(db, twoDaysAgo, 'cloudflare', { requests: 10000, cachedRequests: 8000, threats: 12, wafEvents: 34 });

  const config = configWithEnv(NEUTRAL);
  await withApp(config, async (base) => {
    const defRes = await fetch(`${base}/api/sources/history`);
    assert.equal(defRes.status, 200);
    const defBody = await defRes.json();
    assert.equal(defBody.days, 90);
    const row = defBody.series.find((pt) => pt.date === twoDaysAgo);
    assert.deepEqual(row, {
      date: twoDaysAgo,
      visitors: 400,
      pageviews: 1200,
      clicks: 90,
      adRevenue: 8.75,
      aiSpend: 1.25,
      wafEvents: 34,
    });

    const lowRes = await fetch(`${base}/api/sources/history?days=2`);
    assert.equal((await lowRes.json()).days, 7);

    const highRes = await fetch(`${base}/api/sources/history?days=999`);
    assert.equal((await highRes.json()).days, 365);
  });
});

test('GET /api/sources/summary matches /api/widget/summary output including tooltip fields', async () => {
  const db = getDb();
  const yestIso = '2026-12-23T15:00:00.000Z';
  const nowIso = '2026-12-24T15:00:00.000Z';

  saveSnapshot(
    db,
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 400, screenPageViews: 1000 },
          yesterday: { totalUsers: 450, screenPageViews: 1100 },
        },
      },
    },
    { fetchedAt: yestIso },
  );
  saveSnapshot(
    db,
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 500, screenPageViews: 1200 },
          yesterday: { totalUsers: 600, screenPageViews: 1500 },
          mtd: { totalUsers: 12000, screenPageViews: 30000 },
          mtdPeriod: { startDate: '2026-12-01', endDate: '2026-12-24' },
        },
      },
    },
    { fetchedAt: nowIso },
  );
  saveSnapshot(
    db,
    'adsense',
    {
      sections: {
        daily: { ok: true, currency: 'USD', todayDate: '2026-12-24', today: { estimatedEarnings: 10 }, yesterday: { estimatedEarnings: 20 } },
        mtd: { ok: true, currency: 'USD', estimatedEarnings: 200, rpm: 4.5, startDate: '2026-12-01', endDate: '2026-12-24' },
      },
    },
    { fetchedAt: nowIso },
  );
  saveSnapshot(
    db,
    'openrouter',
    { sections: { key: { ok: true, usage: 25, usageMonthly: 25 } } },
    { fetchedAt: nowIso },
  );

  const config = configWithEnv({
    ...NEUTRAL,
    GOOGLE_SERVICE_ACCOUNT_JSON_BASE64: 'fake',
    GA4_PROPERTY_ID: '123',
    ADSENSE_ACCOUNT_ID: 'pub-123',
    OPENROUTER_API_KEY: 'or-key',
  });
  const fixedNow = () => new Date('2026-12-24T15:05:00.000Z');
  const token = 'widget-parity-token';

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { user: { email: 'tester@example.com' }, csrfToken: 'test-csrf-token' };
    next();
  });
  app.use('/api/sources', sourcesRouter(config, { now: fixedNow }));
  app.use('/api/widget', widgetRouter(config, { env: { WIDGET_API_TOKEN: token }, now: fixedNow }));

  const { server, base } = await listen(app);
  try {
    const [sourcesRes, widgetRes] = await Promise.all([
      fetch(`${base}/api/sources/summary`),
      fetch(`${base}/api/widget/summary`, { headers: { authorization: `Bearer ${token}` } }),
    ]);

    assert.equal(sourcesRes.status, 200);
    assert.equal(widgetRes.status, 200);

    const sourcesSummary = await sourcesRes.json();
    const widgetSummary = await widgetRes.json();
    assert.deepEqual(sourcesSummary, widgetSummary);

    const visitors = sourcesSummary.items.find((item) => item.key === 'visitors');
    assert.ok(visitors.pace.tooltip, 'pace tooltip is populated for web UI');
    assert.ok(visitors.mtd.tooltip, 'mtd tooltip is populated for web UI');
    assert.ok(sourcesSummary.month.net.tooltip, 'net MTD tooltip is populated for web UI');
  } finally {
    server.close();
  }
});
