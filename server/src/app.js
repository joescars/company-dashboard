import crypto from 'node:crypto';
import path from 'node:path';

import express from 'express';
import session from 'express-session';

import { loadConfig } from './lib/config.js';
import { securityHeaders } from './lib/security.js';
import { SqliteSessionStore } from './lib/session-store.js';
import { shellHandler } from './lib/shell.js';
import { csrfProtection } from './middleware/auth.js';
import { adminRouter } from './routes/admin.js';
import { annotationsRouter } from './routes/annotations.js';
import { authRouter } from './routes/auth.js';
import { configRouter } from './routes/config.js';
import { healthRouter } from './routes/health.js';
import { sourcesRouter } from './routes/sources.js';
import { widgetRouter } from './routes/widget.js';

/**
 * Assemble middleware and routes. Kept as a factory so tests can build an
 * app without binding a port, and so the config is resolved per instance.
 */
export function createApp({
  config = loadConfig(),
  sessionStore,
  sessionSecret,
  getPollerStatus,
  fetchImpl,
} = {}) {
  const app = express();

  app.disable('x-powered-by');
  // Behind an HTTPS reverse proxy, Express must trust X-Forwarded-Proto so
  // express-session sets Secure cookies instead of looping on login.
  app.set('trust proxy', 1);
  app.use(securityHeaders());
  app.use(express.json({ limit: '256kb' }));

  // Sessions are backed by SQLite so logins survive a container restart.
  app.use(
    session({
      name: 'cd.sid',
      secret: resolveSessionSecret(sessionSecret),
      store: sessionStore || new SqliteSessionStore(),
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE !== 'false',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    }),
  );

  // Public, non-sensitive endpoints.
  app.use('/api/health', healthRouter());
  app.use('/api/auth', authRouter());

  // Branding and the enabled-source flags only — never IDs or secrets. Public
  // so the sign-in screen can render the company name.
  app.use('/api/config', configRouter(config));

  // Any write must carry the session's CSRF token.
  app.use('/api', csrfProtection());

  // Operator-only. Write-only by design: reports set/not-set, never values.
  app.use('/api/admin', adminRouter({ config, getPollerStatus, fetchImpl }));

  // User-authored date annotations shown on sparklines.
  app.use('/api/annotations', annotationsRouter());

  // Cached source data and on-demand refreshes. Reads and writes are both
  // auth-guarded; the refresh POST also carries the CSRF token above.
  app.use('/api/sources', sourcesRouter(config, { fetchImpl }));

  // Read-only mobile widget summary authenticated by WIDGET_API_TOKEN.
  app.use('/api/widget', widgetRouter(config));

  // Built assets must be served before the SPA fallback, otherwise every
  // /assets/*.js request would return index.html and the app would never mount.
  const distDir = path.resolve(process.cwd(), 'web/dist');
  app.use(
    express.static(distDir, {
      index: false,
      // Vite fingerprints asset filenames, so they can be cached hard.
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );

  // SPA: serves the built index.html and falls back to it for client routes.
  app.use(shellHandler(config));

  return app;
}

/**
 * The session secret. In production a real secret is expected — falling back to
 * an ephemeral one is safe (it only invalidates sessions on restart) but the
 * operator is told about it rather than silently degraded.
 */
function resolveSessionSecret(explicit) {
  if (explicit) return explicit;
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;

  if (process.env.NODE_ENV === 'production') {
    // eslint-disable-next-line no-console
    console.warn(
      '[auth] SESSION_SECRET is not set; using an ephemeral secret. ' +
        'Users will be signed out whenever the process restarts. ' +
        'Generate one with: openssl rand -hex 32',
    );
  }

  return crypto.randomBytes(32).toString('hex');
}
