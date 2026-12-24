import assert from 'node:assert/strict';
import test from 'node:test';

import { extractDailyRollups } from '../src/lib/rollups.js';

test('extractDailyRollups extracts GA4 today and yesterday metrics', () => {
  const rows = extractDailyRollups(
    'ga4',
    {
      sections: {
        daily: {
          ok: true,
          today: { totalUsers: 120, sessions: 150, screenPageViews: 400 },
          yesterday: { totalUsers: 110, sessions: 140, screenPageViews: 360 },
        },
      },
    },
    { fetchedAt: '2026-12-24T15:00:00.000Z', timeZone: 'UTC' },
  );

  assert.deepEqual(rows, [
    { date: '2026-12-23', metrics: { totalUsers: 110, sessions: 140, screenPageViews: 360 } },
    { date: '2026-12-24', metrics: { totalUsers: 120, sessions: 150, screenPageViews: 400 } },
  ]);
});

test('extractDailyRollups backfills series for simpleAnalytics, searchConsole, adsense, openrouter, and cloudflare', () => {
  const saRows = extractDailyRollups('simpleAnalytics', {
    sections: {
      daily: {
        ok: true,
        days: [{ date: '2026-12-22', visitors: 90, pageviews: 210 }],
      },
    },
  });
  assert.deepEqual(saRows, [
    { date: '2026-12-22', metrics: { visitors: 90, pageviews: 210 } },
  ]);

  const gscRows = extractDailyRollups('searchConsole', {
    daily: {
      rows: [{ date: '2026-12-21', clicks: 45, impressions: 900, ctr: 0.05, position: 8.2 }],
    },
  });
  assert.deepEqual(gscRows, [
    { date: '2026-12-21', metrics: { clicks: 45, impressions: 900, ctr: 0.05, position: 8.2 } },
  ]);

  const adsRows = extractDailyRollups('adsense', {
    sections: {
      daily: {
        ok: true,
        rows: [
          {
            date: '2026-12-21',
            estimatedEarnings: 14.2,
            pageViews: 1000,
            impressions: 2400,
            clicks: 9,
            rpm: 14.2,
          },
        ],
      },
    },
  });
  assert.deepEqual(adsRows, [
    {
      date: '2026-12-21',
      metrics: {
        estimatedEarnings: 14.2,
        pageViews: 1000,
        impressions: 2400,
        clicks: 9,
        rpm: 14.2,
      },
    },
  ]);

  const orRows = extractDailyRollups('openrouter', {
    sections: {
      activity: {
        ok: true,
        daily: [{ date: '2026-12-20', usage: 2.35 }],
      },
    },
  });
  assert.deepEqual(orRows, [{ date: '2026-12-20', metrics: { usage: 2.35 } }]);

  const cfRows = extractDailyRollups(
    'cloudflare',
    {
      sections: {
        traffic: {
          ok: true,
          daily: [
            { date: '2026-12-23', requests: 5000, cachedRequests: 4000, threats: 4 },
            { date: '2026-12-24', requests: 2500, cachedRequests: 2000, threats: 2 },
          ],
        },
        waf: { ok: true, totalEvents: 19 },
      },
    },
    { fetchedAt: '2026-12-24T15:00:00.000Z', timeZone: 'UTC' },
  );
  assert.deepEqual(cfRows, [
    {
      date: '2026-12-23',
      metrics: { requests: 5000, cachedRequests: 4000, threats: 4, wafEvents: null },
    },
    {
      date: '2026-12-24',
      metrics: { requests: 2500, cachedRequests: 2000, threats: 2, wafEvents: 19 },
    },
  ]);
});
