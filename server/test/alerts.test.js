import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { evaluateAlertsAndDigest } from '../src/lib/alerts.js';
import {
  closeDb,
  getDb,
  hasDigestForDay,
  lastAlertForRule,
  recordAlertSent,
  recordSourceResult,
  runMigrations,
  saveSnapshot,
} from '../src/lib/db.js';
import {
  detectWebhookFormat,
  formatDiscordPayload,
  formatJsonPayload,
  formatNtfyRequest,
  formatSlackPayload,
  sendWebhook,
} from '../src/lib/notifier.js';
import { startSourcePoller } from '../src/lib/poller.js';

function freshDb() {
  closeDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-alerts-'));
  const db = getDb({ dataDir: dir });
  const ran = runMigrations(db);
  return { db, dir, ran };
}

function makeFakeFetch(status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status };
  };
  return { calls, fetchImpl };
}

test('003_alerts migration creates alert_history table and helpers work', () => {
  const { db, dir, ran } = freshDb();
  try {
    assert.ok(ran.includes('003_alerts.sql'), '003_alerts.sql migration ran');
    assert.equal(lastAlertForRule(db, 'waf_spike'), null);
    assert.equal(hasDigestForDay(db, '2026-06-15'), false);

    recordAlertSent(db, {
      ruleKey: 'waf_spike',
      sentAt: '2026-06-15T10:00:00.000Z',
      summary: 'first',
    });
    recordAlertSent(db, {
      ruleKey: 'waf_spike',
      sentAt: '2026-06-15T12:00:00.000Z',
      summary: 'second',
    });
    recordAlertSent(db, {
      ruleKey: 'daily_digest',
      sentAt: '2026-06-15T13:00:00.000Z',
      digestDay: '2026-06-15',
      summary: 'digest',
    });

    assert.equal(lastAlertForRule(db, 'waf_spike').summary, 'second');
    assert.equal(hasDigestForDay(db, '2026-06-15'), true);
    assert.equal(hasDigestForDay(db, '2026-06-16'), false);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectWebhookFormat auto-detects discord, slack, ntfy, json and honors overrides', () => {
  assert.equal(detectWebhookFormat('https://discord.com/api/webhooks/123/abc'), 'discord');
  assert.equal(detectWebhookFormat('https://hooks.slack.com/services/T/B/X'), 'slack');
  assert.equal(detectWebhookFormat('https://ntfy.sh/my-topic'), 'ntfy');
  assert.equal(detectWebhookFormat('https://example.com/hook'), 'json');
  assert.equal(detectWebhookFormat('https://example.com/hook', 'discord'), 'discord');
  assert.equal(detectWebhookFormat('https://discord.com/api/webhooks/123/abc', 'json'), 'json');
});

test('formatters build expected payloads for discord, slack, ntfy, and json', () => {
  const details = [{ label: 'Events', value: '2,400' }];
  const ts = '2026-06-15T12:00:00.000Z';

  const discord = formatDiscordPayload({
    title: 'WAF Spike',
    message: 'Spike detected',
    severity: 'critical',
    details,
    companyName: 'Acme',
    timestamp: ts,
  });
  assert.ok(discord.content.includes('Acme'));
  assert.equal(discord.embeds.length, 1);
  assert.equal(discord.embeds[0].title, 'WAF Spike');
  assert.ok(discord.embeds[0].description.includes('Events: 2,400'));
  assert.equal(discord.embeds[0].timestamp, ts);
  assert.equal(typeof discord.embeds[0].color, 'number');

  const slack = formatSlackPayload({
    title: 'WAF Spike',
    message: 'Spike detected',
    details,
    companyName: 'Acme',
  });
  assert.ok(slack.text.includes('*Acme — WAF Spike*'));
  assert.ok(slack.text.includes('• Events: 2,400'));

  const ntfy = formatNtfyRequest({
    title: 'WAF Spike',
    message: 'Spike detected',
    severity: 'warning',
    details,
    companyName: 'Acme',
  });
  assert.equal(ntfy.headers.Title, 'Acme: WAF Spike');
  assert.equal(ntfy.headers.Priority, 'high');
  assert.ok(ntfy.body.includes('Spike detected'));
  assert.ok(ntfy.body.includes('Events: 2,400'));

  const json = formatJsonPayload({
    event: 'alert',
    severity: 'info',
    title: 'Digest',
    message: 'Morning report',
    companyName: 'Acme',
    timestamp: ts,
    details,
  });
  assert.deepEqual(json, {
    event: 'alert',
    severity: 'info',
    title: 'Digest',
    message: 'Morning report',
    companyName: 'Acme',
    timestamp: ts,
    details,
  });
});

test('sendWebhook never throws and redacts URL from errors', async () => {
  const secretUrl = 'https://discord.com/api/webhooks/12345/super-secret-token';
  const resultErr = await sendWebhook({
    url: secretUrl,
    title: 'Test',
    message: 'Hi',
    fetchImpl: async () => {
      throw new Error(`connect ECONNREFUSED ${secretUrl}`);
    },
  });
  assert.equal(resultErr.ok, false);
  assert.ok(!resultErr.error.includes('super-secret-token'), 'webhook URL must be redacted');

  const resultHttp = await sendWebhook({
    url: secretUrl,
    title: 'Test',
    message: 'Hi',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(resultHttp.ok, false);
  assert.ok(resultHttp.error.includes('500'));
  assert.ok(!resultHttp.error.includes('super-secret-token'));
});

test('evaluateAlertsAndDigest is a complete no-op when ALERT_WEBHOOK_URL is unset', async () => {
  const { db, dir } = freshDb();
  try {
    const { calls, fetchImpl } = makeFakeFetch();
    const res = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      { env: {}, fetchImpl, failStreaks: { ga4: 10 }, db },
    );
    assert.equal(res.disabled, true);
    assert.equal(calls.length, 0);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WAF spike rule fires on spike, respects min events/multiplier/0-disable, and enforces cooldown', async () => {
  const { db, dir } = freshDb();
  try {
    const now = new Date('2026-06-15T15:00:00.000Z');
    // Baseline ~24h ago: 500 events. Current: 1,600 events (3.2x).
    saveSnapshot(
      db,
      'cloudflare',
      { ok: true, sections: { waf: { ok: true, totalEvents: 500 } } },
      { fetchedAt: '2026-06-14T15:00:00.000Z' },
    );
    saveSnapshot(
      db,
      'cloudflare',
      { ok: true, sections: { waf: { ok: true, totalEvents: 1600 } } },
      { fetchedAt: '2026-06-15T15:00:00.000Z' },
    );

    const env = {
      ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X',
      ALERT_COOLDOWN_MINUTES: '360',
      ALERT_WAF_SPIKE_MULTIPLIER: '3',
      ALERT_WAF_MIN_EVENTS: '1000',
    };

    // Disabled when multiplier is 0.
    const disabledRun = makeFakeFetch();
    const r0 = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      { env: { ...env, ALERT_WAF_SPIKE_MULTIPLIER: '0' }, now: () => now, fetchImpl: disabledRun.fetchImpl, db },
    );
    assert.equal(r0.sent.length, 0);
    assert.equal(disabledRun.calls.length, 0);

    // Suppressed when below min events.
    const minRun = makeFakeFetch();
    const rMin = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      { env: { ...env, ALERT_WAF_MIN_EVENTS: '2000' }, now: () => now, fetchImpl: minRun.fetchImpl, db },
    );
    assert.equal(rMin.sent.length, 0);

    // Fires when exceeding multiplier and min events.
    const run1 = makeFakeFetch();
    const r1 = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      { env, now: () => now, fetchImpl: run1.fetchImpl, db, log: { warn() {} } },
    );
    assert.equal(r1.sent.length, 1);
    assert.equal(r1.sent[0].ruleKey, 'waf_spike');
    assert.equal(run1.calls.length, 1);
    const slackBody = JSON.parse(run1.calls[0].init.body);
    assert.ok(slackBody.text.includes('1,600'));

    // Suppressed inside cooldown window (1 hour later).
    const run2 = makeFakeFetch();
    const r2 = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      {
        env,
        now: () => new Date('2026-06-15T16:00:00.000Z'),
        fetchImpl: run2.fetchImpl,
        db,
      },
    );
    assert.equal(r2.sent.length, 0);
    assert.equal(r2.skipped.length, 1);
    assert.equal(r2.skipped[0].ruleKey, 'waf_spike');
    assert.equal(r2.skipped[0].reason, 'cooldown');
    assert.equal(run2.calls.length, 0);

    // Fires again after cooldown window (7 hours later).
    const run3 = makeFakeFetch();
    const r3 = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      {
        env,
        now: () => new Date('2026-06-15T22:00:00.000Z'),
        fetchImpl: run3.fetchImpl,
        db,
      },
    );
    assert.equal(r3.sent.length, 1);
    assert.equal(run3.calls.length, 1);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenRouter credits/budget, AdSense health alerts, and source fail streaks trigger alerts', async () => {
  const { db, dir } = freshDb();
  try {
    const now = new Date('2026-06-15T12:00:00.000Z');
    saveSnapshot(
      db,
      'openrouter',
      {
        ok: true,
        sections: {
          credits: { ok: true, remaining: 4.5 },
          activity: {
            ok: true,
            daily: [
              { date: '2026-05-31', usage: 50 },
              { date: '2026-06-05', usage: 60 },
              { date: '2026-06-12', usage: 45 },
            ],
          },
        },
      },
      { fetchedAt: now.toISOString() },
    );
    saveSnapshot(
      db,
      'adsense',
      {
        ok: true,
        sections: {
          health: {
            ok: true,
            alerts: [
              { id: 'ads-txt-missing', severity: 'SEVERE', type: 'POLICY', message: 'ads.txt missing' },
              {
                code: 'ctr_spike',
                severity: 'warn',
                label: 'CTR spike',
                detail: 'CTR 4.2% vs 1.5% baseline',
              },
            ],
          },
        },
      },
      { fetchedAt: now.toISOString() },
    );
    recordSourceResult(db, 'ga4', { ok: false, error: 'HTTP 503' });

    const { calls, fetchImpl } = makeFakeFetch();
    const res = await evaluateAlertsAndDigest(
      { companyName: 'Acme', timeZone: 'UTC' },
      {
        env: {
          ALERT_WEBHOOK_URL: 'https://ntfy.sh/test-topic',
          ALERT_OPENROUTER_MIN_CREDITS: '10',
          ALERT_OPENROUTER_MONTHLY_BUDGET: '100',
          ALERT_SOURCE_FAIL_STREAK: '3',
        },
        now: () => now,
        fetchImpl,
        failStreaks: new Map([
          ['ga4', 3],
          ['adsense', 2],
        ]),
        db,
        log: { warn() {} },
      },
    );

    const ruleKeys = res.sent.map((entry) => entry.ruleKey).sort();
    assert.deepEqual(ruleKeys, [
      'adsense_health:ads_txt_missing',
      'adsense_health:ctr_spike',
      'openrouter_low_credits',
      'openrouter_monthly_budget',
      'source_fail:ga4',
    ]);
    assert.equal(calls.length, 5);
    assert.equal(calls[0].init.headers.Priority, 'high');
    assert.ok(calls.some((call) => call.init.body.includes('HTTP 503')));
    const ctrCall = calls.find((call) => call.init.headers.Title.includes('CTR spike'));
    assert.ok(ctrCall, 'expected Issue #22 CTR spike alert title to be preserved');
    assert.equal(ctrCall.init.headers.Priority, 'high');
    assert.ok(ctrCall.init.body.includes('CTR 4.2% vs 1.5% baseline'));
    assert.ok(ctrCall.init.body.includes('Code: ctr_spike'));
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daily digest fires once on or after DIGEST_HOUR in TIMEZONE with yesterday metrics', async () => {
  const { db, dir } = freshDb();
  try {
    // 2026-06-15T11:30:00Z is 07:30 EDT in America/New_York (before 08:00).
    // 2026-06-15T12:15:00Z is 08:15 EDT in America/New_York (at/after 08:00).
    saveSnapshot(
      db,
      'ga4',
      {
        ok: true,
        sections: {
          daily: {
            ok: true,
            yesterday: { totalUsers: 420, screenPageViews: 980 },
          },
        },
      },
      { fetchedAt: '2026-06-15T11:00:00.000Z' },
    );
    saveSnapshot(
      db,
      'searchConsole',
      {
        ok: true,
        daily: {
          yesterday: { date: '2026-06-14', clicks: 135 },
        },
      },
      { fetchedAt: '2026-06-15T11:00:00.000Z' },
    );
    saveSnapshot(
      db,
      'adsense',
      {
        ok: true,
        sections: {
          mtd: { ok: true, currency: 'USD', estimatedEarnings: 250 },
          daily: {
            ok: true,
            currency: 'USD',
            yesterday: { date: '2026-06-14', estimatedEarnings: 18.75 },
          },
        },
      },
      { fetchedAt: '2026-06-15T11:00:00.000Z' },
    );
    saveSnapshot(
      db,
      'openrouter',
      {
        ok: true,
        sections: {
          key: { ok: true, usageMonthly: 40 },
        },
      },
      { fetchedAt: '2026-06-15T11:00:00.000Z' },
    );
    saveSnapshot(
      db,
      'cloudflare',
      {
        ok: true,
        sections: {
          waf: {
            ok: true,
            totalEvents: 120,
            byAction: [
              { action: 'block', count: 87 },
              { action: 'managed_challenge', count: 33 },
            ],
          },
        },
      },
      { fetchedAt: '2026-06-15T11:00:00.000Z' },
    );

    const env = {
      ALERT_WEBHOOK_URL: 'https://example.com/webhook',
      DIGEST_HOUR: '8',
    };
    const config = { companyName: 'Acme', timeZone: 'America/New_York' };

    // 07:30 EDT -> too early
    const early = makeFakeFetch();
    const rEarly = await evaluateAlertsAndDigest(config, {
      env,
      now: () => new Date('2026-06-15T11:30:00.000Z'),
      fetchImpl: early.fetchImpl,
      db,
    });
    assert.equal(rEarly.sent.length, 0);
    assert.equal(early.calls.length, 0);

    // 08:15 EDT -> sends once
    const onTime = makeFakeFetch();
    const rSent = await evaluateAlertsAndDigest(config, {
      env,
      now: () => new Date('2026-06-15T12:15:00.000Z'),
      fetchImpl: onTime.fetchImpl,
      db,
    });
    assert.equal(rSent.sent.length, 1);
    assert.equal(rSent.sent[0].ruleKey, 'daily_digest');
    assert.equal(rSent.sent[0].digestDay, '2026-06-15');
    assert.equal(onTime.calls.length, 1);

    const payload = JSON.parse(onTime.calls[0].init.body);
    assert.equal(payload.event, 'daily_digest');
    const map = Object.fromEntries(payload.details.map((entry) => [entry.label, entry.value]));
    assert.equal(map.Visitors, '420');
    assert.equal(map['Page views'], '980');
    assert.equal(map['Search clicks'], '135');
    assert.equal(map['Ad revenue'], '$18.75');
    assert.equal(map['Net MTD'], '+$210.00');
    assert.equal(map['Cloudflare WAF blocks'], '87');

    // 09:00 EDT same day -> skipped
    const later = makeFakeFetch();
    const rLater = await evaluateAlertsAndDigest(config, {
      env,
      now: () => new Date('2026-06-15T13:00:00.000Z'),
      fetchImpl: later.fetchImpl,
      db,
    });
    assert.equal(rLater.sent.length, 0);
    assert.equal(rLater.skipped[0].reason, 'already_sent');
    assert.equal(later.calls.length, 0);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startSourcePoller tracks consecutive fail streaks, resets on success, and isolates alert errors', async () => {
  const { dir } = freshDb();
  try {
    const config = {
      sources: {
        ga4: { enabled: true },
        adsense: { enabled: true },
      },
    };
    const seenStreaks = [];
    let attempt = 0;

    const poller = startSourcePoller(config, {
      intervalMs: 0,
      env: { ALERT_WEBHOOK_URL: 'https://example.com/hook' },
      log: { warn() {} },
      refreshSource: async (sourceKey) => {
        attempt += 1;
        if (sourceKey === 'ga4') {
          if (attempt <= 3) return { status: 502, body: { ok: false, message: 'boom' } };
          return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: { ok: true } };
      },
      evaluateAlerts: async (_cfg, { failStreaks }) => {
        seenStreaks.push({ ga4: failStreaks.get('ga4'), adsense: failStreaks.get('adsense') });
        if (seenStreaks.length === 1) throw new Error('alert eval boom');
      },
    });

    await poller.runOnce();
    assert.deepEqual(seenStreaks[0], { ga4: 1, adsense: 0 });
    await poller.runOnce();
    assert.deepEqual(seenStreaks[1], { ga4: 2, adsense: 0 });
    await poller.runOnce();
    assert.deepEqual(seenStreaks[2], { ga4: 0, adsense: 0 });
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
