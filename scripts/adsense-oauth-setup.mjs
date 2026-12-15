#!/usr/bin/env node
/**
 * One-time local OAuth 2.0 helper to obtain an ADSENSE_REFRESH_TOKEN.
 *
 * Google's AdSense Management API v2 does not accept service accounts; it
 * requires a user OAuth 2.0 refresh token with `adsense.readonly` scope.
 *
 * Usage:
 *   1. In Google Cloud Console, enable "AdSense Management API".
 *   2. Create an OAuth 2.0 Client ID (Desktop app, or Web app with redirect URI
 *      http://127.0.0.1:8787/callback) and set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET
 *      (or ADSENSE_CLIENT_ID + ADSENSE_CLIENT_SECRET) in .env or the environment.
 *   3. Run: node --env-file=.env scripts/adsense-oauth-setup.mjs
 *   4. Open the printed URL in your browser, approve read-only AdSense access,
 *      and paste the printed ADSENSE_REFRESH_TOKEN into .env.
 */

import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.ADSENSE_OAUTH_PORT || 8787);
const HOST = process.env.ADSENSE_OAUTH_HOST || '0.0.0.0';
const REDIRECT_URI = (process.env.ADSENSE_OAUTH_REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`).trim();
const SCOPE = 'https://www.googleapis.com/auth/adsense.readonly';

const clientId = (process.env.ADSENSE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '').trim();
const clientSecret = (process.env.ADSENSE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || '').trim();

if (!clientId || !clientSecret) {
  console.error(
    'Missing OAuth client credentials.\n' +
      'Set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (or ADSENSE_CLIENT_ID + ADSENSE_CLIENT_SECRET) in .env first.',
  );
  process.exit(1);
}

const state = crypto.randomBytes(16).toString('hex');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', clientId);
authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', SCOPE);
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');
authUrl.searchParams.set('state', state);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (url.pathname !== '/callback') {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const returnedState = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (error) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(`Authorization denied: ${error}`);
    server.close();
    process.exit(1);
  }

  if (!code || returnedState !== state) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Missing authorization code or state mismatch.');
    return;
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const body = await tokenRes.json();
    if (!tokenRes.ok || !body.refresh_token) {
      throw new Error(body.error_description || body.error || `HTTP ${tokenRes.status} (no refresh_token returned)`);
    }

    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('AdSense authorization complete! You can close this tab and check your terminal.');

    console.log('\nSuccess! Add this line to your .env file:\n');
    console.log(`ADSENSE_REFRESH_TOKEN=${body.refresh_token}\n`);

    // Also try to discover the AdSense publisher account ID to save a step.
    if (body.access_token) {
      try {
        const acctRes = await fetch('https://adsense.googleapis.com/v2/accounts', {
          headers: { authorization: `Bearer ${body.access_token}` },
        });
        const acctBody = await acctRes.json();
        const accounts = acctBody.accounts || [];
        if (accounts.length > 0) {
          console.log('Detected AdSense account(s):');
          for (const acct of accounts) {
            const id = String(acct.name || '').replace(/^accounts\//, '');
            console.log(`  ADSENSE_ACCOUNT_ID=${id}   (${acct.displayName || 'AdSense'})`);
          }
          console.log('');
        }
      } catch {
        // Optional convenience lookup; ignore errors.
      }
    }

    server.close();
    process.exit(0);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`Token exchange failed: ${err.message}`);
    console.error('Token exchange failed:', err.message);
    server.close();
    process.exit(1);
  }
});

server.listen(PORT, HOST, () => {
  console.log('Open this URL in your browser to authorize read-only AdSense access:\n');
  console.log(authUrl.toString());
  console.log(`\nListening on http://${HOST}:${PORT} for callback ${REDIRECT_URI} ...`);
});
