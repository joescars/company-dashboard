import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sign } from 'cookie-signature';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-annotations-'));
process.env.DATA_DIR = dataDir;
process.env.NODE_ENV = 'test';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/lib/config.js');
const { closeDb, getDb, runMigrations } = await import('../src/lib/db.js');

runMigrations(getDb());

const SESSION_SECRET = 'test-secret';
const app = createApp({ config: loadConfig(), sessionSecret: SESSION_SECRET });

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
const SESSION_COOKIE = ['cd', 'sid'].join('.');

function cookieHeader(sid) {
  const signed = `s:${sign(sid, SESSION_SECRET)}`;
  return `${SESSION_COOKIE}=${encodeURIComponent(signed)}`;
}

function signIn({ email = 'user@example.com', csrf = 'test-csrf-token' } = {}) {
  const sid = `ann-${Math.random().toString(36).slice(2)}`;
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const data = {
    cookie: { originalMaxAge: 86400000, expires, httpOnly: true, path: '/' },
    user: { email, name: 'Test User' },
    csrfToken: csrf,
  };
  getDb()
    .prepare('INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)')
    .run(sid, JSON.stringify(data), Date.now() + 86400000);
  return { sid, csrf, cookie: cookieHeader(sid) };
}

test.after(() => {
  server.close();
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('annotations endpoints enforce authentication and CSRF', async () => {
  const getUnauth = await fetch(`${base}/api/annotations`);
  assert.equal(getUnauth.status, 401);

  const { cookie, csrf } = signIn();

  // CSRF middleware rejects writes without X-CSRF-Token.
  const postNoCsrf = await fetch(`${base}/api/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ date: '2026-12-01', label: 'No CSRF' }),
  });
  assert.equal(postNoCsrf.status, 403);

  const deleteNoCsrf = await fetch(`${base}/api/annotations/1`, {
    method: 'DELETE',
    headers: { cookie },
  });
  assert.equal(deleteNoCsrf.status, 403);

  // Even with a CSRF token, unauthenticated POST/DELETE are rejected.
  const postUnauth = await fetch(`${base}/api/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ date: '2026-12-01', label: 'Unauth' }),
  });
  assert.equal(postUnauth.status, 403);
});

test('annotations CRUD happy path and ordering (date DESC, id DESC)', async () => {
  const { cookie, csrf } = signIn();

  const initialRes = await fetch(`${base}/api/annotations`, { headers: { cookie } });
  assert.equal(initialRes.status, 200);
  assert.deepEqual(await initialRes.json(), { annotations: [] });

  const createA = await fetch(`${base}/api/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
    body: JSON.stringify({ date: '2026-12-10', label: 'First event' }),
  });
  assert.equal(createA.status, 201);
  const a = await createA.json();
  assert.equal(a.date, '2026-12-10');
  assert.equal(a.label, 'First event');
  assert.equal(a.category, 'general');
  assert.equal(a.notes, null);
  assert.ok(a.createdAt);

  const createB = await fetch(`${base}/api/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
    body: JSON.stringify({
      date: '2026-12-15',
      label: 'Ad layout update',
      category: 'ads',
      notes: 'Switched sticky anchor slot',
    }),
  });
  assert.equal(createB.status, 201);
  const b = await createB.json();
  assert.equal(b.category, 'ads');
  assert.equal(b.notes, 'Switched sticky anchor slot');

  const createC = await fetch(`${base}/api/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
    body: JSON.stringify({ date: '2026-12-15', label: 'Same-day follow-up', category: 'seo' }),
  });
  assert.equal(createC.status, 201);
  const c = await createC.json();

  const listRes = await fetch(`${base}/api/annotations`, { headers: { cookie } });
  assert.equal(listRes.status, 200);
  const { annotations } = await listRes.json();
  assert.deepEqual(
    annotations.map((item) => item.id),
    [c.id, b.id, a.id],
    'ordered by date DESC, id DESC',
  );

  const delRes = await fetch(`${base}/api/annotations/${b.id}`, {
    method: 'DELETE',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true });

  const afterDel = await fetch(`${base}/api/annotations`, { headers: { cookie } });
  const remaining = (await afterDel.json()).annotations;
  assert.deepEqual(
    remaining.map((item) => item.id),
    [c.id, a.id],
  );
});

test('annotations validation rejects invalid date, label, category, and notes', async () => {
  const { cookie, csrf } = signIn();
  const post = (body) =>
    fetch(`${base}/api/annotations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify(body),
    });

  const badFormat = await post({ date: '12/01/2026', label: 'Bad date' });
  assert.equal(badFormat.status, 400);
  assert.equal((await badFormat.json()).error, 'invalid_date');

  const badCalendar = await post({ date: '2026-02-31', label: 'Impossible date' });
  assert.equal(badCalendar.status, 400);
  assert.equal((await badCalendar.json()).error, 'invalid_date');

  const emptyLabel = await post({ date: '2026-12-01', label: '   ' });
  assert.equal(emptyLabel.status, 400);
  assert.equal((await emptyLabel.json()).error, 'invalid_label');

  const longLabel = await post({ date: '2026-12-01', label: 'x'.repeat(81) });
  assert.equal(longLabel.status, 400);
  assert.equal((await longLabel.json()).error, 'invalid_label');

  const badCategory = await post({ date: '2026-12-01', label: 'Okay', category: 'bogus' });
  assert.equal(badCategory.status, 400);
  assert.equal((await badCategory.json()).error, 'invalid_category');

  const longNotes = await post({ date: '2026-12-01', label: 'Okay', notes: 'n'.repeat(301) });
  assert.equal(longNotes.status, 400);
  assert.equal((await longNotes.json()).error, 'invalid_notes');
});

test('DELETE /api/annotations/:id returns 404 for unknown or invalid ids', async () => {
  const { cookie, csrf } = signIn();

  const unknown = await fetch(`${base}/api/annotations/999999`, {
    method: 'DELETE',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(unknown.status, 404);

  const nonNumeric = await fetch(`${base}/api/annotations/not-an-id`, {
    method: 'DELETE',
    headers: { 'x-csrf-token': csrf, cookie },
  });
  assert.equal(nonNumeric.status, 404);
});
