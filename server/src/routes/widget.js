import crypto from 'node:crypto';

import { Router } from 'express';

import { latestSnapshot, snapshotNear } from '../lib/db.js';
import { buildWidgetSummary, SUMMARY_SOURCES } from '../lib/widget-summary.js';

/**
 * Read-only mobile widget endpoints authenticated by a static Bearer token
 * (`WIDGET_API_TOKEN`) instead of a Google OAuth browser session.
 *
 *   GET /api/widget/summary   headline stats (Visitors, Views, Clicks, Ad rev, AI spend, Net MTD)
 *
 * Security model:
 * - Disabled (503) unless `WIDGET_API_TOKEN` is set in the environment.
 * - Constant-time SHA-256 comparison so token length/content cannot be probed.
 * - Strictly read-only against the local SQLite snapshot cache: never calls
 *   upstream APIs and never grants access to `/api/sources` or `/api/admin`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function widgetRouter(config, { env = process.env, now } = {}) {
  const router = Router();

  router.use(requireWidgetToken(env));

  router.get('/summary', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const baseline = req.query.baseline === '7d' ? '7d' : 'yesterday';

    const snapshotsBySource = {};
    for (const key of SUMMARY_SOURCES) {
      if (!config?.sources?.[key]?.enabled) continue;
      const snapshot = latestSnapshot(null, key);
      const fetchedAt = snapshot?.fetchedAt ?? null;
      snapshotsBySource[key] = {
        data: snapshot?.payload ?? null,
        fetchedAt,
        sameTimeYesterday: snapshotNearOffset(key, fetchedAt, DAY_MS),
        sameTimeLastWeek: snapshotNearOffset(key, fetchedAt, 7 * DAY_MS),
      };
    }

    const summary = buildWidgetSummary(config, snapshotsBySource, {
      now: now ? now() : new Date(),
      baseline,
    });

    return res.json(summary);
  });

  return router;
}

function requireWidgetToken(env) {
  return function widgetAuthMiddleware(req, res, next) {
    const expected = String(env.WIDGET_API_TOKEN ?? '').trim();
    if (!expected) {
      return res.status(503).json({
        error: 'widget_not_configured',
        message: 'Set WIDGET_API_TOKEN to enable the widget API.',
      });
    }

    const authHeader = String(req.get('authorization') ?? '');
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const provided = match ? match[1].trim() : '';

    if (!provided || !tokensMatch(expected, provided)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="company-dashboard-widget"');
      return res.status(401).json({
        error: 'invalid_widget_token',
        message: 'A valid Bearer token is required.',
      });
    }

    return next();
  };
}

function tokensMatch(expected, provided) {
  const left = crypto.createHash('sha256').update(expected).digest();
  const right = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(left, right);
}

function snapshotNearOffset(source, fetchedAt, offsetMs) {
  if (!fetchedAt) return null;
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms)) return null;
  const prev = snapshotNear(null, source, new Date(ms - offsetMs).toISOString());
  return prev ? { id: prev.id, fetchedAt: prev.fetchedAt, payload: prev.payload } : null;
}
