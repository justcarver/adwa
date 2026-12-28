import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, rmSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { initLibrary, handleLibrary } from './library.js';
import { initCatalog, seedStarterLibrary } from './catalog.js';
import { initImports, handleImports } from './imports.js';
import { readAiConfig, normalizeAiConfig } from './ai-provider.js';
import { readPublicSource } from './source-network.js';
import { preparePublicVideo } from './video.js';
import { initTraining, handleTraining } from './training.js';
import { initSync, handleSync } from './sync.js';

const derive = promisify(scrypt);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const BODY_LIMIT = 8 * 1024 * 1024;
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../web');
const MIME_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function webBuildId() {
  const hash = createHash('sha256');
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const file = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) hash.update(file.slice(WEB_ROOT.length)).update(readFileSync(file));
    }
  }
  visit(WEB_ROOT);
  return hash.digest('hex').slice(0, 24);
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function publicUser(row) {
  return { id: row.id, email: row.email, displayName: row.display_name, createdAt: row.created_at };
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$32768$${salt}$${key.toString('hex')}`;
}

async function checkPassword(password, stored) {
  const [, , salt, encoded] = stored.split('$');
  const key = await derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const expected = Buffer.from(encoded, 'hex');
  return expected.length === key.length && timingSafeEqual(expected, key);
}

function validateEmail(value) {
  if (typeof value !== 'string' || value.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) fail(400, 'Enter a valid email address.');
  return value.trim().toLowerCase();
}

function validateName(value) {
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 80) fail(400, 'Display name must contain 1–80 characters.');
  return value.trim();
}

function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 256) fail(400, 'Password must contain 10–256 characters.');
  return value;
}

function migrate(db, seedCatalog) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS app_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('SELECT version FROM app_migrations WHERE version = 1').get()) {
      db.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX sessions_expiry ON sessions(expires_at);
      `);
      db.prepare('INSERT INTO app_migrations(version, applied_at) VALUES(1, ?)').run(new Date().toISOString());
    }
    initLibrary(db);
    initTraining(db);
    initSync(db);
    initCatalog(db);
    initImports(db);
    if (!db.prepare('SELECT version FROM app_migrations WHERE version = 2').get()) {
      db.prepare('INSERT INTO app_migrations(version, applied_at) VALUES(2, ?)').run(new Date().toISOString());
    }
    if (!db.prepare('SELECT version FROM app_migrations WHERE version = 3').get()) {
      db.prepare('INSERT INTO app_migrations(version, applied_at) VALUES(3, ?)').run(new Date().toISOString());
    }
    if (!db.prepare('SELECT version FROM app_migrations WHERE version = 4').get()) {
      db.prepare('INSERT INTO app_migrations(version, applied_at) VALUES(4, ?)').run(new Date().toISOString());
    }
    if (seedCatalog) for (const row of db.prepare('SELECT id FROM users').all()) seedStarterLibrary(db, row.id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createApp({ dataDir = resolve('data'), allowSignup = false, secureCookies = false,
  requireSetupCode = false, mediaQuotaBytes = 0, seedCatalog = true, aiConfig, readSource = readPublicSource, prepareVideo = preparePublicVideo } = {}) {
  if (!Number.isSafeInteger(mediaQuotaBytes) || mediaQuotaBytes < 0) throw new Error("Invalid media quota.");
  const providerConfig = normalizeAiConfig(aiConfig === undefined ? readAiConfig() : aiConfig);
  const buildId = webBuildId();
  if (typeof dataDir !== 'string' || dataDir.length === 0) throw new Error('dataDir must be a non-empty path.');
  const absoluteDataDir = resolve(dataDir);
  mkdirSync(absoluteDataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(absoluteDataDir, 'adwa.sqlite'));
  try { migrate(db, seedCatalog); } catch (error) { db.close(); throw error; }
  const setupPath = resolve(absoluteDataDir, 'setup-code.txt');
  let setupCode;
  if (requireSetupCode && !db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    setupCode = randomBytes(16).toString('hex');
    try {
      rmSync(setupPath, { force: true });
      writeFileSync(setupPath, setupCode + '\n', { mode: 0o600, flag: 'wx' });
    } catch (error) { db.close(); throw error; }
  }
  const failures = new Map();
  const dummyHash = `scrypt$32768$${'0'.repeat(32)}$${'0'.repeat(128)}`;
  let activePasswordJobs = 0;

  async function passwordWork(operation) {
    if (activePasswordJobs >= 4) fail(429, 'Authentication is busy. Please try again shortly.');
    activePasswordJobs++;
    try { return await operation(); } finally { activePasswordJobs--; }
  }

  function checkRateLimit(req, email, operation) {
    // A reverse proxy may make every visitor share one socket address. Keep
    // throttles specific to the account and operation; do not trust forwarded IPs.
    const key = `${req.socket.remoteAddress || 'unknown'}|${operation}|${email}`;
    const entry = failures.get(key);
    if (entry && entry.until <= Date.now()) failures.delete(key);
    else if (entry && entry.count >= 10) fail(429, 'Too many failed attempts. Try again in 15 minutes.');
    return key;
  }

  function recordFailure(key) {
    const now = Date.now();
    if (failures.size >= 10000) {
      for (const [key, entry] of failures) if (entry.until <= now) failures.delete(key);
      if (failures.size >= 10000) failures.delete(failures.keys().next().value);
    }
    const current = failures.get(key);
    failures.set(key, current && current.until > now ? { ...current, count: current.count + 1 } : { count: 1, until: now + 15 * 60 * 1000 });
  }

  function createSession(res, userId) {
    const token = randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    db.prepare('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashToken(token), userId, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', `adwa_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secureCookies ? '; Secure' : ''}`);
  }

  function sessionToken(req) {
    const cookie = req.headers.cookie || '';
    return cookie.split(';').map(value => value.trim()).find(value => value.startsWith('adwa_session='))?.slice('adwa_session='.length) || '';
  }

  function currentUser(req) {
    const token = sessionToken(req);
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const row = db.prepare('SELECT users.* FROM users JOIN sessions ON sessions.user_id = users.id WHERE sessions.token_hash = ? AND sessions.expires_at > ?').get(hashToken(token), Date.now());
    return row ? publicUser(row) : null;
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: http: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, object) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(object));
    };
    let parsedBody;
    const body = async () => {
      if (parsedBody !== undefined) return parsedBody;
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'Send a JSON request with Content-Type: application/json.');
      const declared = Number(req.headers['content-length']);
      if (declared > BODY_LIMIT) fail(413, 'Request is too large (maximum 8 MB).');
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > BODY_LIMIT) fail(413, 'Request is too large (maximum 8 MB).');
        chunks.push(chunk);
      }
      try { parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { fail(400, 'Request body must contain valid JSON.'); }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) fail(400, 'Request body must be a JSON object.');
      return parsedBody;
    };

    try {
      const url = new URL(req.url, 'http://localhost');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const origin = req.headers.origin;
        if (origin) {
          let parsedOrigin;
          try { parsedOrigin = new URL(origin); } catch { fail(403, 'This request must come from the same origin.'); }
          const expectedProtocol = secureCookies || req.socket.encrypted ? 'https:' : 'http:';
          if (parsedOrigin.protocol !== expectedProtocol || parsedOrigin.host !== req.headers.host) fail(403, 'This request must come from the same origin.');
        }
        if (req.headers['sec-fetch-site'] === 'cross-site') fail(403, 'Cross-site requests are not allowed.');
      }

      if (url.pathname === '/api/health' && req.method === 'GET') return send(200, { ok: true });
      if (url.pathname === '/api/status' && req.method === 'GET') {
        const needsSetup = db.prepare('SELECT COUNT(*) AS count FROM users').get().count === 0;
        return send(200, { needsSetup, ...(setupCode ? { setupCodeRequired: true } : {}), registrationEnabled: needsSetup || allowSignup });
      }
      if (url.pathname === '/api/auth/register' && req.method === 'POST') {
        if (!allowSignup && db.prepare('SELECT COUNT(*) AS count FROM users').get().count > 0) fail(403, 'Registration is disabled. Ask the instance owner to enable it.');
        const input = await body();
        if (setupCode && input.setupCode !== setupCode) fail(403, 'Enter the current setup code from the server data directory.');
        const email = validateEmail(input.email);
        const displayName = validateName(input.displayName);
        const password = validatePassword(input.password);
        const key = checkRateLimit(req, email, 'register');
        try {
          const passwordHash = await passwordWork(() => hashPassword(password));
          const user = { id: randomUUID(), email, displayName, createdAt: new Date().toISOString() };
          db.exec('BEGIN IMMEDIATE');
          try {
            if (!allowSignup && db.prepare('SELECT COUNT(*) AS count FROM users').get().count > 0) fail(403, 'Registration is disabled. Ask the instance owner to enable it.');
            if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) fail(409, 'An account with this email already exists.');
            db.prepare('INSERT INTO users(id,email,display_name,password_hash,created_at) VALUES(?,?,?,?,?)').run(user.id, email, displayName, passwordHash, user.createdAt);
            if (seedCatalog) seedStarterLibrary(db, user.id);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          if (setupCode) {
            setupCode = undefined;
            try { rmSync(setupPath, { force: true }); }
            catch { console.warn('Remove the expired setup-code.txt from the data directory.'); }
          }
          createSession(res, user.id);
          return send(201, { user });
        } catch (error) { if (error.status === 409) recordFailure(key); throw error; }
      }
      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        const input = await body();
        const email = validateEmail(input.email);
        const password = validatePassword(input.password);
        const key = checkRateLimit(req, email, 'login');
        try {
          const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
          const valid = await passwordWork(() => checkPassword(password, row?.password_hash || dummyHash));
          if (!row || !valid) fail(401, 'Email or password is incorrect.');
          createSession(res, row.id);
          return send(200, { user: publicUser(row) });
        } catch (error) { if (error.status === 401) recordFailure(key); throw error; }
      }
      if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
        if (req.headers['x-adwa-owner'] && currentUser(req)?.id !== req.headers['x-adwa-owner']) fail(403, 'The account changed in another tab. Sign in again before continuing.');
        const token = sessionToken(req);
        if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
        res.setHeader('Set-Cookie', `adwa_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`);
        return send(200, { ok: true });
      }

      if (url.pathname.startsWith('/api/')) {
        if (url.pathname !== '/api/me' && !/^\/api\/(?:exercises|routines|media|catalog|imports|schedules|sessions|records|sync)(?:\/[^/]+)?$/.test(url.pathname)) fail(404, 'API endpoint not found.');
        const user = currentUser(req);
        if (!user) fail(401, 'Sign in to continue.');
        if (req.headers['x-adwa-owner'] && req.headers['x-adwa-owner'] !== user.id) fail(403, 'The account changed in another tab. Sign in again before continuing.');
        if (url.pathname === '/api/me' && req.method === 'GET') return send(200, { user });
        if (url.pathname === '/api/me' && req.method === 'PATCH') {
          const input = await body();
          const displayName = validateName(input.displayName);
          db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, user.id);
          return send(200, { user: { ...user, displayName } });
        }
        const context = { req, res, url, db, user, dataDir: absoluteDataDir, mediaQuotaBytes, body, send, fail };
        if (await handleSync(context)) return;
        if (await handleTraining(context)) return;
        if (await handleImports({ ...context, aiConfig: providerConfig, readSource, prepareVideo })) return;
        if (await handleLibrary(context)) return;
        fail(404, 'API endpoint not found.');
      }

      if (!['GET', 'HEAD'].includes(req.method)) fail(404, 'Page not found.');
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { fail(400, 'Invalid URL.'); }
      const target = resolve(WEB_ROOT, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!target.startsWith(`${WEB_ROOT}${sep}`) || pathname.split('/').some(part => part.startsWith('.'))) fail(404, 'Page not found.');
      let contents;
      try { contents = await readFile(target); }
      catch (error) { if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) fail(404, 'Page not found.'); throw error; }
      if (target === resolve(WEB_ROOT, 'sw.js')) {
        contents = Buffer.concat([Buffer.from(`self.ADWA_BUILD_ID = ${JSON.stringify(buildId)};\n`), contents]);
        res.setHeader('Service-Worker-Allowed', '/');
      }
      res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(target)] || 'application/octet-stream', 'Content-Length': contents.length });
      res.end(req.method === 'HEAD' ? undefined : contents);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500 && error.expose !== true) console.error('ADWA request failed:', error.message);
      send(status, { error: status >= 500 && error.expose !== true ? 'Something went wrong. Please try again.' : error.message });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  let closed;
  return {
    server,
    close() {
      if (!closed) closed = new Promise((resolveClose, rejectClose) => {
        const finish = error => {
          try { db.close(); } catch (closeError) { rejectClose(closeError); return; }
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') rejectClose(error); else resolveClose();
        };
        if (server.listening) server.close(finish); else finish();
      });
      return closed;
    },
  };
}
