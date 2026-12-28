import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.js';

const account = { email: 'owner@example.com', password: 'a-long-password-for-adwa', displayName: 'Workout Owner' };

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-accounts-'));
  let app;
  let base;
  async function start() {
    app = createApp({ dataDir, ...options });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  await start();
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return {
    dataDir,
    get origin() { return base; },
    async restart() { await app.close(); await start(); },
    async request(path, { method = 'GET', json, cookie, headers = {}, raw } = {}) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...(json !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
        body: raw ?? (json === undefined ? undefined : JSON.stringify(json)),
      });
      const body = await response.json();
      return { status: response.status, body, headers: response.headers, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    },
  };
}

test('first-account setup, private profile, logout, and subsequent registration defaults', async t => {
  const app = await fixture(t);
  assert.deepEqual((await app.request('/api/status')).body, { needsSetup: true, registrationEnabled: true });
  assert.equal((await app.request('/api/me')).status, 401);
  const registered = await app.request('/api/auth/register', { method: 'POST', json: account, headers: { origin: app.origin } });
  assert.equal(registered.status, 201);
  assert.deepEqual(Object.keys(registered.body.user).sort(), ['createdAt', 'displayName', 'email', 'id']);
  assert.match(registered.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000/);
  assert.deepEqual((await app.request('/api/status')).body, { needsSetup: false, registrationEnabled: false });
  const me = await app.request('/api/me', { cookie: registered.cookie });
  assert.equal(me.body.user.email, account.email);
  const profile = await app.request('/api/me', { method: 'PATCH', cookie: registered.cookie, json: { displayName: '  New Name  ' } });
  assert.equal(profile.body.user.displayName, 'New Name');
  const closedSignup = await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'second@example.com' } });
  assert.equal(closedSignup.status, 403);
  assert.equal((await app.request('/api/auth/logout', { method: 'POST', cookie: registered.cookie })).status, 200);
  assert.equal((await app.request('/api/me', { cookie: registered.cookie })).status, 401);
});

test('authentication and profile survive server restart with hashed credentials and sessions', async t => {
  const app = await fixture(t);
  const registered = await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'OWNER@EXAMPLE.COM' } });
  const db = new DatabaseSync(join(app.dataDir, 'adwa.sqlite'));
  const stored = db.prepare('SELECT password_hash FROM users').get();
  assert.match(stored.password_hash, /^scrypt\$32768\$/);
  assert.ok(!stored.password_hash.includes(account.password));
  const session = db.prepare('SELECT token_hash FROM sessions').get();
  assert.notEqual(session.token_hash, registered.cookie.split('=')[1]);
  db.close();
  await app.restart();
  assert.equal((await app.request('/api/me', { cookie: registered.cookie })).status, 200);
  const login = await app.request('/api/auth/login', { method: 'POST', json: account });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.email, account.email);
  const wrong = await app.request('/api/auth/login', { method: 'POST', json: { ...account, password: 'a-wrong-long-password' } });
  assert.equal(wrong.status, 401);
  const unknown = await app.request('/api/auth/login', { method: 'POST', json: { ...account, email: 'missing@example.com' } });
  assert.equal(unknown.body.error, wrong.body.error);
});

test('opt-in registration permits distinct accounts but normalizes duplicate emails', async t => {
  const app = await fixture(t, { allowSignup: true, secureCookies: true });
  const first = await app.request('/api/auth/register', { method: 'POST', json: account });
  assert.match(first.headers.get('set-cookie'), /; Secure/);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'OWNER@EXAMPLE.COM' } })).status, 409);
  const second = await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'second@example.com', displayName: 'Second' } });
  assert.equal(second.status, 201);
  assert.notEqual(first.body.user.id, second.body.user.id);
  assert.equal((await app.request('/api/me', { cookie: first.cookie })).body.user.displayName, account.displayName);
  assert.equal((await app.request('/api/me', { cookie: second.cookie })).body.user.displayName, 'Second');
});

test('simultaneous setup requests cannot create multiple first accounts', async t => {
  const app = await fixture(t);
  const results = await Promise.all([0, 1, 2].map(index => app.request('/api/auth/register', { method: 'POST', json: { ...account, email: `owner${index}@example.com` } })));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 403, 403]);
});

test('stale tabs cannot read, mutate, or log out the account now signed in', async t => {
  const app = await fixture(t, { allowSignup: true });
  const alice = await app.request('/api/auth/register', { method: 'POST', json: account });
  const bob = await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'bob@example.com', displayName: 'Bob' } });
  const stale = { cookie: bob.cookie, headers: { 'X-ADWA-Owner': alice.body.user.id } };
  assert.equal((await app.request('/api/me', stale)).status, 403);
  assert.equal((await app.request('/api/exercises', stale)).status, 403);
  assert.equal((await app.request('/api/me', { ...stale, method: 'PATCH', json: { displayName: 'Wrong account' } })).status, 403);
  assert.equal((await app.request('/api/auth/logout', { ...stale, method: 'POST' })).status, 403);
  const current = { cookie: bob.cookie, headers: { 'X-ADWA-Owner': bob.body.user.id } };
  assert.equal((await app.request('/api/me', current)).body.user.displayName, 'Bob');
  assert.equal((await app.request('/api/auth/logout', { ...current, method: 'POST' })).status, 200);
  assert.equal((await app.request('/api/me', { cookie: bob.cookie })).status, 401);
});

test('bad input, malformed JSON, cross-origin writes, and session tampering are rejected', async t => {
  const app = await fixture(t);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: { ...account, password: 'short' } })).status, 400);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: { ...account, email: 'not-an-email' } })).status, 400);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', raw: '{' })).status, 400);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', raw: '[]' })).status, 400);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: account, headers: { origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: account, headers: { origin: app.origin.replace('http:', 'https:') } })).status, 403);
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: account, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const registered = await app.request('/api/auth/register', { method: 'POST', json: account });
  assert.equal((await app.request('/api/me', { cookie: `${registered.cookie}tampered` })).status, 401);
  assert.equal((await app.request('/api/me', { method: 'PATCH', cookie: registered.cookie, json: { displayName: ' ' } })).status, 400);
  const missing = await app.request('/api/no-such-route', { cookie: registered.cookie });
  assert.equal(missing.status, 404);
  assert.equal(typeof missing.body.error, 'string');
  assert.equal((await app.request('/api/no-such-route')).status, 404);
  assert.equal((await app.request('/%2e%2e%2fapp-idea.md')).status, 404);
  assert.equal((await app.request('/.env')).status, 404);
  const health = await app.request('/api/health');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);
});

test('parallel password work is bounded to protect host resources', async t => {
  const app = await fixture(t, { allowSignup: true });
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => app.request('/api/auth/register', {
    method: 'POST', json: { ...account, email: `parallel${index}@example.com` },
  })));
  assert.ok(results.some(result => result.status === 201));
  assert.ok(results.some(result => result.status === 429));
  assert.ok(results.every(result => [201, 429].includes(result.status)));
});

test('expired sessions no longer authorize requests', async t => {
  const app = await fixture(t);
  const registered = await app.request('/api/auth/register', { method: 'POST', json: account });
  const db = new DatabaseSync(join(app.dataDir, 'adwa.sqlite'));
  db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
  db.close();
  assert.equal((await app.request('/api/me', { cookie: registered.cookie })).status, 401);
});

test('failed authentication is rate limited per account behind a shared proxy address', async t => {
  const app = await fixture(t, { allowSignup: true });
  await app.request('/api/auth/register', { method: 'POST', json: account });
  const second = { ...account, email: 'second@example.com', displayName: 'Second' };
  assert.equal((await app.request('/api/auth/register', { method: 'POST', json: second })).status, 201);
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await app.request('/api/auth/login', { method: 'POST', json: { ...account, password: 'a-wrong-password-here' } });
    assert.equal(response.status, 401);
  }
  assert.equal((await app.request('/api/auth/login', { method: 'POST', json: account })).status, 429);
  assert.equal((await app.request('/api/auth/login', { method: 'POST', json: second })).status, 200);
});

test('disabled registration requests cannot lock out existing account login', async t => {
  const app = await fixture(t);
  await app.request('/api/auth/register', { method: 'POST', json: account });
  for (let attempt = 0; attempt < 12; attempt++) {
    assert.equal((await app.request('/api/auth/register', { method: 'POST', json: account })).status, 403);
  }
  assert.equal((await app.request('/api/auth/login', { method: 'POST', json: account })).status, 200);
});

test('closing an app that never listened releases the database and is idempotent', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-unstarted-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = createApp({ dataDir });
  await app.close();
  await app.close();
  const reopened = createApp({ dataDir });
  await reopened.close();
});

test('protected setup rotates on restart, expires after registration and leaves existing accounts alone', async t => {
  const app = await fixture(t, { requireSetupCode: true, secureCookies: true });
  const path = join(app.dataDir, 'setup-code.txt');
  const code = async () => (await readFile(path, 'utf8')).trim();
  const register = setupCode => app.request('/api/auth/register', {
    method: 'POST', json: { ...account, setupCode }, headers: { origin: app.origin.replace('http:', 'https:') },
  });
  const first = await code();
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.deepEqual((await app.request('/api/status')).body, { needsSetup: true, registrationEnabled: true, setupCodeRequired: true });
  assert.equal((await register()).status, 403);
  await app.restart();
  assert.equal((await register(first)).status, 403);
  const current = await code();
  const response = await register(current);
  assert.equal(response.status, 201);
  assert.match(response.headers.get('set-cookie'), /; Secure/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  await app.restart();
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.equal((await register(current)).status, 403);
  assert.equal((await app.request('/api/me', { cookie: response.cookie })).status, 200);
});
