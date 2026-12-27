import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Router } from 'express';

import { buildWidgetSummary, loadSummarySnapshots } from '../lib/widget-summary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WIDGET_SCRIPT_PATH = path.resolve(__dirname, '../../../scripts/iphone-widget.js');

/**
 * Read-only mobile widget endpoints authenticated by a static Bearer token
 * (`WIDGET_API_TOKEN`) instead of a Google OAuth browser session.
 *
 *   GET /api/widget/summary   headline stats (Visitors, Views, Clicks, Ad rev, AI spend, Net MTD)
 *   GET /api/widget/script    latest Scriptable widget source (ETag-cached) for auto-sync loaders
 *
 * Security model:
 * - Disabled (503) unless `WIDGET_API_TOKEN` is set in the environment.
 * - Constant-time SHA-256 comparison so token length/content cannot be probed.
 * - Strictly read-only against the local SQLite snapshot cache: never calls
 *   upstream APIs and never grants access to `/api/sources` or `/api/admin`.
 */

export function widgetRouter(
  config,
  { env = process.env, now, scriptPath = DEFAULT_WIDGET_SCRIPT_PATH } = {},
) {
  const router = Router();

  router.use(requireWidgetToken(env));

  router.get('/summary', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const baseline = req.query.baseline === '7d' ? '7d' : 'yesterday';

    const snapshotsBySource = loadSummarySnapshots(config);
    const summary = buildWidgetSummary(config, snapshotsBySource, {
      now: now ? now() : new Date(),
      baseline,
    });

    return res.json(summary);
  });

  router.get('/script', (req, res) => {
    let source;
    try {
      source = fs.readFileSync(scriptPath, 'utf8');
    } catch {
      return res.status(404).json({
        error: 'widget_script_not_found',
        message: 'Widget script is not available on this server.',
      });
    }

    const etag = `"${crypto.createHash('sha256').update(source).digest('hex').slice(0, 16)}"`;
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);

    if (req.get('if-none-match') === etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.status(200).send(source);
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
