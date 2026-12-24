import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sign } from 'cookie-signature';

// Point the database at a throwaway directory before importing anything that
// opens it. The session store constructs on first use.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-admin-'));
process.env.DATA_DIR = dataDir;
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/lib/config.js');
const { getDb, runMigrations } = await import('../src/lib/db.js');

runMigrations(getDb());

const SESSION_SECRET = 'test-secret';
const app = createApp({ config: loadConfig(), sessionSecret: SESSION_SECRET });

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

// express-session ignores unsigned session ids, so the test cookie has to be
// signed the same way the app signs it. The name is assembled at runtime to
// keep secret-shaped literals out of the source.
const SESSION_COOKIE = ['cd', 'sid'].join('.');

function cookieHeader(sid) {
  const signed = `s:${sign(sid, SESSION_SECRET)}`;
  return `${SESSION_COOKIE}=${encodeURIComponent(signed)}`;
}

/** Insert a signed-in session directly so we can exercise the guarded route. */
function signIn({ email = 'admin@example.com', csrf = 'test-csrf-token' } = {}) {
  const sid = `test-${Math.random().toString(36).slice(2)}`;
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const data = {
    cookie: { originalMaxAge: 86400000, expires, httpOnly: true, path: '/' },
    user: { email, name: 'Test Admin' },
    csrfToken: csrf,
  };
  getDb()
    .prepare('INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)')
    .run(sid, JSON.stringify(data), Date.now() + 86400000);
  return { sid, csrf, cookie: cookieHeader(sid) };
}

test.after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('GET /api/admin/env is refused without a session', async () => {
  const response = await fetch(`${base}/api/admin/env`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'authentication_required');
});

test('GET /api/admin/env lists every group and variable for a signed-in operator', async () => {
  const { cookie } = signIn();
  const response = await fetch(`${base}/api/admin/env`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.ok(Array.isArray(body.groups));
  assert.ok(body.groups.length >= 10, 'all groups are present');

  const names = body.groups.flatMap((group) => group.variables.map((variable) => variable.name));
  assert.ok(names.includes('COMPANY_NAME'));
  assert.ok(names.includes('SESSION_SECRET'));
  assert.ok(names.includes('OPENROUTER_API_KEY'));

  for (const group of body.groups) {
    assert.ok(group.id, 'every group has an id');
    assert.ok(group.label, 'every group has a label');
    assert.ok(
      typeof group.description === 'string' && group.description.length > 0,
      `${group.id} has a description`,
    );
    for (const variable of group.variables) {
      assert.equal(typeof variable.set, 'boolean', `${variable.name} reports set/not-set`);
      assert.ok(
        typeof variable.description === 'string' && variable.description.length > 0,
        `${variable.name} has a description`,
      );
      assert.ok(
        typeof variable.howToGet === 'string' && variable.howToGet.length > 0,
        `${variable.name} has howToGet instructions`,
      );
      assert.equal(typeof variable.live, 'boolean');
    }
  }
});

test('GET /api/admin/env never returns a value', async () => {
  const secret = 'super-secret-value-do-not-leak';
  process.env.SESSION_SECRET = secret;

  const { cookie } = signIn();
  const response = await fetch(`${base}/api/admin/env`, {
    headers: { cookie },
  });
  const text = await response.text();

  assert.ok(!text.includes(secret), 'the secret value must not appear in the response');
  assert.ok(text.includes('SESSION_SECRET'), 'the name is still listed');

  const body = JSON.parse(text);
  const sessionSecret = body.groups
    .flatMap((group) => group.variables)
    .find((variable) => variable.name === 'SESSION_SECRET');
  assert.equal(sessionSecret.set, true, 'presence is reported');

  delete process.env.SESSION_SECRET;
});

test('POST /api/admin/env rejects unknown variables', async () => {
  const { csrf, cookie } = signIn();
  const response = await fetch(`${base}/api/admin/env`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      cookie,
    },
    body: JSON.stringify({ NOT_A_REAL_VARIABLE: 'x' }),
  });

  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, 'unknown_variables');
  assert.deepEqual(body.unknown, ['NOT_A_REAL_VARIABLE']);
});

test('POST /api/admin/env applies known variables without echoing values', async () => {
  const { csrf, cookie } = signIn();
  const response = await fetch(`${base}/api/admin/env`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      cookie,
    },
    body: JSON.stringify({ COMPANY_NAME: 'Written Corp' }),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.applied, ['COMPANY_NAME']);
  assert.ok(body.restartRequired.includes('COMPANY_NAME'), 'boot-time variable needs a restart');

  const text = JSON.stringify(body);
  assert.ok(!text.includes('Written Corp'), 'the written value is not echoed back');
  assert.equal(process.env.COMPANY_NAME, 'Written Corp', 'the value reached the process');

  delete process.env.COMPANY_NAME;
});

test('POST /api/admin/env clears a variable when given an empty string', async () => {
  process.env.SIMPLE_ANALYTICS_SITE = 'example.com';
  const { csrf, cookie } = signIn();

  const response = await fetch(`${base}/api/admin/env`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      cookie,
    },
    body: JSON.stringify({ SIMPLE_ANALYTICS_SITE: '' }),
  });

  assert.equal(response.status, 200);
  assert.equal(process.env.SIMPLE_ANALYTICS_SITE, '', 'the variable is set to empty');

  const check = await fetch(`${base}/api/admin/env`, {
    headers: { cookie },
  });
  const body = await check.json();
  const variable = body.groups
    .flatMap((group) => group.variables)
    .find((entry) => entry.name === 'SIMPLE_ANALYTICS_SITE');
  assert.equal(variable.set, false, 'an empty value counts as not set');

  delete process.env.SIMPLE_ANALYTICS_SITE;
});

test('POST /api/admin/alerts/test requires CSRF and returns 503 when unconfigured', async () => {
  delete process.env.ALERT_WEBHOOK_URL;
  const { csrf, cookie } = signIn();

  const noCsrf = await fetch(`${base}/api/admin/alerts/test`, {
    method: 'POST',
    headers: { cookie },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).error, 'invalid_csrf_token');

  const unconfigured = await fetch(`${base}/api/admin/alerts/test`, {
    method: 'POST',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(unconfigured.status, 503);
  const body = await unconfigured.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'alerts_not_configured');
});

test('POST /api/admin/alerts/test sends a test alert and reports ok or error without leaking URL', async () => {
  const { createServer } = await import('node:http');
  let received = null;
  let respondStatus = 200;
  const webhookServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      received = { method: req.method, path: req.url, body: JSON.parse(raw) };
      res.writeHead(respondStatus);
      res.end('ok');
    });
  });
  await new Promise((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  const secretPath = '/hook-secret-123';
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${webhookServer.address().port}${secretPath}`;

  try {
    const { csrf, cookie } = signIn();
    const okRes = await fetch(`${base}/api/admin/alerts/test`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrf, cookie },
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });
    assert.equal(received.method, 'POST');
    assert.equal(received.path, secretPath);
    assert.equal(received.body.event, 'test');

    respondStatus = 500;
    const failRes = await fetch(`${base}/api/admin/alerts/test`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrf, cookie },
    });
    assert.equal(failRes.status, 200);
    const failBody = await failRes.json();
    assert.equal(failBody.ok, false);
    assert.ok(failBody.error.includes('500'));
    assert.ok(!failBody.error.includes(secretPath), 'webhook URL must not leak in error');
  } finally {
    delete process.env.ALERT_WEBHOOK_URL;
    webhookServer.close();
  }
});

test('GET /api/admin/diagnostics requires auth and returns db + poller stats without leaking paths or secrets', async () => {
  const unauth = await fetch(`${base}/api/admin/diagnostics`);
  assert.equal(unauth.status, 401);

  const secret = 'diag-super-secret-value';
  process.env.OPENROUTER_API_KEY = secret;
  const diagApp = createApp({
    config: loadConfig(),
    sessionSecret: SESSION_SECRET,
    getPollerStatus: () => ({
      enabled: true,
      intervalMinutes: 30,
      running: false,
      lastRunAt: '2026-12-24T12:00:00.000Z',
      nextRunAt: '2026-12-24T12:30:00.000Z',
      lastResults: [{ source: 'ga4', skipped: false, ok: true }],
    }),
  });
  const diagServer = await new Promise((resolve) => {
    const s = diagApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const diagBase = `http://127.0.0.1:${diagServer.address().port}`;

  try {
    const { saveSnapshot } = await import('../src/lib/db.js');
    saveSnapshot(null, 'ga4', { ok: true }, { fetchedAt: '2026-12-24T12:00:00.000Z' });

    const { cookie } = signIn();
    const res = await fetch(`${diagBase}/api/admin/diagnostics`, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const text = await res.text();
    assert.ok(!text.includes(secret), 'must never leak env secret values');
    assert.ok(!text.includes(dataDir), 'must never leak DATA_DIR filesystem paths');

    const body = JSON.parse(text);
    assert.equal(typeof body.db.sizeBytes, 'number');
    assert.ok(body.db.totalSnapshots >= 1);
    assert.equal(body.db.bySource.ga4.count, 1);
    assert.equal(body.db.bySource.ga4.newestAt, '2026-12-24T12:00:00.000Z');
    assert.equal(body.poller.enabled, true);
    assert.equal(body.poller.intervalMinutes, 30);
    assert.equal(body.poller.lastRunAt, '2026-12-24T12:00:00.000Z');
    assert.deepEqual(body.poller.lastResults, [{ source: 'ga4', skipped: false, ok: true }]);
  } finally {
    diagServer.close();
    delete process.env.OPENROUTER_API_KEY;
  }
});

test('POST /api/admin/test-source/:source checks auth/CSRF, returns 404/503, and does not overwrite snapshots', async () => {
  const { cookie, csrf } = signIn();

  // CSRF check
  const noCsrf = await fetch(`${base}/api/admin/test-source/simpleAnalytics`, {
    method: 'POST',
    headers: { cookie },
  });
  assert.equal(noCsrf.status, 403);

  // Unknown source
  const unknown = await fetch(`${base}/api/admin/test-source/nope`, {
    method: 'POST',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(unknown.status, 404);

  // Disabled source returns 503
  const disabled = await fetch(`${base}/api/admin/test-source/simpleAnalytics`, {
    method: 'POST',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(disabled.status, 503);

  // Enabled source executes live probe without overwriting cached snapshot
  const savedSite = process.env.SIMPLE_ANALYTICS_SITE;
  const savedKey = process.env.SIMPLE_ANALYTICS_API_KEY;
  process.env.SIMPLE_ANALYTICS_SITE = 'example.com';
  process.env.SIMPLE_ANALYTICS_API_KEY = 'fake-sa-key';

  const { saveSnapshot, latestSnapshot } = await import('../src/lib/db.js');
  const sentinelStamp = '2026-12-01T00:00:00.000Z';
  saveSnapshot(null, 'simpleAnalytics', { sentinel: true }, { fetchedAt: sentinelStamp });

  const probeApp = createApp({
    config: loadConfig(),
    sessionSecret: SESSION_SECRET,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          visitors: 123,
          pageviews: 456,
          seconds_on_page: 42,
          histogram: [{ date: '2026-12-24', pageviews: 456, visitors: 123 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const probeServer = await new Promise((resolve) => {
    const s = probeApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const probeBase = `http://127.0.0.1:${probeServer.address().port}`;

  try {
    const res = await fetch(`${probeBase}/api/admin/test-source/simpleAnalytics`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrf, cookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, 'simpleAnalytics');
    assert.equal(body.ok, true);
    assert.equal(typeof body.latencyMs, 'number');
    assert.ok(body.latencyMs >= 0);
    assert.equal(body.error, null);
    assert.equal(body.sections.summary.ok, true);
    assert.equal(body.sections.daily.ok, true);

    const after = latestSnapshot(null, 'simpleAnalytics');
    assert.equal(after.fetchedAt, sentinelStamp, 'live test must not overwrite stored snapshot');
    assert.deepEqual(after.payload, { sentinel: true });
  } finally {
    probeServer.close();
    if (savedSite === undefined) delete process.env.SIMPLE_ANALYTICS_SITE;
    else process.env.SIMPLE_ANALYTICS_SITE = savedSite;
    if (savedKey === undefined) delete process.env.SIMPLE_ANALYTICS_API_KEY;
    else process.env.SIMPLE_ANALYTICS_API_KEY = savedKey;
  }
});
