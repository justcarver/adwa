import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.js';
import { isLocalAddress, normalizeAiConfig, readAiConfig } from '../server/ai-provider.js';
import { extractSourceContent } from '../server/imports.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6O4sAAAAASUVORK5CYII=';
const prose = 'This session combines a controlled pressing movement with a timed core hold. Extract the described workout for review.';
const generated = {
  name: 'Extracted strength', tags: ['home'], description: 'A workout from the supplied source.',
  items: [{ name: 'Push-up', sets: 3, reps: 10, instructions: 'Keep a steady position.', equipment: [], tags: ['bodyweight'],
    imageUrl: 'https://invented.example/picture.jpg', demoUrl: 'https://invented.example/video', exerciseId: 'model-invented-id' },
  { name: 'Plank', sets: 2, durationSeconds: 30 }],
};

async function provider(t, behavior) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const captured = { path: req.url, headers: req.headers, bytes };
    if (req.headers['content-type']?.includes('application/json')) captured.json = JSON.parse(bytes.toString());
    requests.push(captured);
    if (behavior) return behavior(captured, res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.url.endsWith('/audio/transcriptions') ? JSON.stringify({ text: prose }) : JSON.stringify({ choices: [{ message: { content: JSON.stringify(generated) }, finish_reason: 'stop' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, config: { mode: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'local-test-model', apiKey: 'server-only-secret', maxOutputTokens: 512 } };
}

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-imports-'));
  let app;
  let base;
  async function start() {
    app = createApp({ dataDir, allowSignup: true, seedCatalog: false, ...options });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  await start();
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const clients = [];
  function client() {
    let cookie = '';
    const request = async (path, method = 'GET', body) => {
      const response = await fetch(`${base}${path}`, { method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, data: await response.json() };
    };
    request.raw = (path, options) => fetch(`${base}${path}`, { ...options,
      headers: { 'Content-Type': 'application/json', cookie, ...options.headers },
    });
    clients.push(request);
    return request;
  }
  const alice = client();
  assert.equal((await alice('/api/auth/register', 'POST', { displayName: 'Alice', email: 'alice@imports.test', password: 'a-long-test-password' })).status, 201);
  return { alice, client, dataDir, restart: async () => { await app.close(); await start(); } };
}

test('provider configuration is explicit, bounded, and local mode rejects public or cloud-routed destinations', () => {
  assert.equal(readAiConfig({}).mode, 'disabled');
  assert.equal(normalizeAiConfig({ mode: 'local', model: 'test', baseUrl: '' }).baseUrl, 'http://127.0.0.1:11434/v1');
  assert.throws(() => readAiConfig({ ADWA_AI_MODE: 'local' }), /MODEL/);
  assert.throws(() => normalizeAiConfig({ mode: 'local', model: 'test', baseUrl: 'https://8.8.8.8/v1' }), /private LAN/);
  assert.throws(() => normalizeAiConfig({ mode: 'local', model: 'gpt-oss:120b-cloud' }), /cloud-routed/);
  assert.throws(() => normalizeAiConfig({ mode: 'local', model: 'test', videoEnabled: true, transcriptionModel: 'audio:cloud' }), /cloud-routed/);
  assert.throws(() => normalizeAiConfig({ mode: 'cloud', model: 'test', apiKey: 'secret', baseUrl: 'http://example.com/v1' }), /HTTPS/);
  assert.throws(() => readAiConfig({ ADWA_AI_DAILY_LIMIT: '0' }), /between/);
  assert.throws(() => normalizeAiConfig({ mode: 'local', model: 'test', videoEnabled: true }), /TRANSCRIPTION_MODEL/);
  assert.equal(isLocalAddress('::ffff:7f00:1'), true);
  assert.equal(isLocalAddress('::ffff:8.8.8.8'), false);
  assert.equal(isLocalAddress('fd00::4'), true);
  assert.equal(isLocalAddress('169.254.169.254'), false);
});

test('unrelated JSON-LD lists cannot become workouts and malformed HTML is processed without suffix rescans', () => {
  for (const type of ['ItemList', 'BreadcrumbList']) {
    const source = `<script type="application/ld+json">${JSON.stringify({ '@type': type, name: 'Related articles', itemListElement: [{ name: 'Deadlift' }] })}</script><p>Article index</p>`;
    assert.equal(extractSourceContent(source).raw, null);
  }
  const attack = '<script>'.repeat(240000);
  const start = performance.now();
  assert.deepEqual(extractSourceContent(attack), { raw: null, text: '' });
  assert.ok(performance.now() - start < 2000, 'a source-sized malformed page cannot stall the server');
  const explicit = extractSourceContent(`<script type='application/ld+json'>${JSON.stringify({ '@type': 'ExercisePlan', name: 'Workout', itemListElement: [{ name: 'Push-up', sets: 3, reps: 10 }] })}</script>`);
  assert.equal(explicit.raw.name, 'Workout');
});

test('disabled AI still imports structured JSON, simple prescriptions, and public-page structured data without model calls', async t => {
  let sourceCalls = 0;
  const { alice } = await fixture(t, { aiConfig: { mode: 'disabled' }, readSource: async () => {
    sourceCalls++;
    return { url: 'https://workout.example.test/page', contentType: 'text/html', text: `<html><script type="application/ld+json">${JSON.stringify(generated)}</script><script>throw new Error('must never execute')</script></html>` };
  } });
  const status = (await alice('/api/imports/status')).data;
  assert.equal(status.enabled, false);
  assert.equal(status.usage.totalRemaining, 20);
  const lines = await alice('/api/imports/preview', 'POST', { kind: 'text', text: 'Home strength\nPush-up 3 x 10\nPlank 2 x 30 sec\nDeadlift 4 x 5 @ 60 kg' });
  assert.equal(lines.status, 200);
  assert.equal(lines.data.method, 'text');
  assert.equal(lines.data.draft.name, 'Home strength');
  assert.deepEqual(lines.data.draft.items.map(item => [item.sets, item.reps, item.durationSeconds, item.weightKg]), [[3, 10, null, null], [2, null, 30, null], [4, 5, null, 60]]);
  const page = await alice('/api/imports/preview', 'POST', { kind: 'url', url: 'https://workout.example.test/page', useAi: false });
  assert.equal(page.status, 200);
  assert.equal(page.data.method, 'structured');
  assert.equal(page.data.draft.sourceUrl, 'https://workout.example.test/page');
  assert.equal(page.data.draft.items[0].sourceUrl, page.data.draft.sourceUrl);
  assert.equal(sourceCalls, 1);
  assert.equal((await alice('/api/exercises')).data.exercises.length, 0);
  assert.equal((await alice('/api/routines')).data.routines.length, 0);
  assert.equal((await alice('/api/imports/preview', 'POST', { kind: 'text', text: prose, useAi: true })).status, 400);
  assert.equal((await alice('/api/imports/status')).data.usage.totalRemaining, 20);
});

test('AI extraction requires consent, sends bounded compatible payloads, and never persists until reviewed commit', async t => {
  const mock = await provider(t);
  const { alice } = await fixture(t, { aiConfig: mock.config });
  const sourceUrl = 'https://example.test/source-workout';
  assert.equal((await alice('/api/imports/preview', 'POST', { kind: 'text', text: prose })).status, 400);
  assert.equal(mock.requests.length, 0);
  const result = await alice('/api/imports/preview', 'POST', { kind: 'text', text: prose, url: sourceUrl, useAi: true });
  assert.equal(result.status, 200);
  assert.equal(result.data.method, 'ai');
  assert.equal(result.data.draft.items[0].imageUrl, '');
  assert.equal(result.data.draft.items[0].demoUrl, '');
  assert.equal(result.data.draft.items[0].exerciseId, undefined);
  assert.equal(result.data.draft.items[0].sourceUrl, sourceUrl);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].json.max_tokens, 512);
  assert.deepEqual(mock.requests[0].json.response_format, { type: 'json_object' });
  assert.match(mock.requests[0].json.messages[0].content, /untrusted data/);
  assert.equal(mock.requests[0].headers.authorization, 'Bearer server-only-secret');
  assert.equal((await alice('/api/routines')).data.routines.length, 0);
  result.data.draft.name = 'Reviewed by me';
  result.data.draft.items[0].reps = 8;
  const committed = await alice('/api/imports/commit', 'POST', { draft: result.data.draft });
  assert.equal(committed.status, 201);
  assert.equal(committed.data.routine.name, 'Reviewed by me');
  assert.equal(committed.data.routine.items[0].reps, 8);
  assert.equal(committed.data.routine.sourceUrl, sourceUrl);
  assert.equal(mock.requests.length, 1, 'commit never calls the provider');
  const status = (await alice('/api/imports/status')).data;
  assert.equal(status.usage.userRemaining, 4);
  assert.ok(!JSON.stringify(status).includes('server-only-secret'));
});

test('walking and running imports preserve explicit distance and steps without inventing reps', async t => {
  const { alice } = await fixture(t, { aiConfig: { mode: 'disabled' } });
  const preview = await alice('/api/imports/preview', 'POST', { kind: 'text', text: 'Movement day\nRun 1 x 5 km\nWalk 1 x 2 mi\nWalk 1 x 4000 steps' });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data.draft.items.map(item => [item.activityType, item.reps, item.distanceMeters, item.steps]), [
    ['run', null, 5000, null], ['walk', null, 3219, null], ['walk', null, null, 4000],
  ]);
  const committed = await alice('/api/imports/commit', 'POST', { draft: preview.data.draft });
  assert.equal(committed.status, 201);
  assert.deepEqual(committed.data.routine.items.map(item => [item.distanceMeters, item.steps]), [[5000, null], [3219, null], [null, 4000]]);
  assert.deepEqual((await alice('/api/exercises')).data.exercises.map(item => item.activityType).sort(), ['run', 'walk'], 'repeated movements reuse the newly created definition');
  for (const invalid of [{ activityType: 'teleport' }, { distanceMeters: -1 }, { steps: 2.5 }]) {
    const response = await alice('/api/imports/preview', 'POST', { kind: 'text', text: JSON.stringify({ name: 'Invalid activity', items: [{ name: 'Run', sets: 1, ...invalid }] }) });
    assert.equal(response.status, 400);
  }
});

test('photo imports validate actual bytes and require a separately enabled vision-capable provider', async t => {
  const mock = await provider(t);
  const { alice } = await fixture(t, { aiConfig: { ...mock.config, visionEnabled: true } });
  const request = { kind: 'image', image: { filename: 'workout.png', data: PNG }, useAi: true };
  assert.equal((await alice('/api/imports/preview', 'POST', { ...request, useAi: false })).status, 400);
  assert.equal((await alice('/api/imports/preview', 'POST', { ...request, image: { filename: 'fake.png', data: Buffer.from('<svg>bad</svg>').toString('base64') } })).status, 400);
  assert.equal(mock.requests.length, 0);
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 200);
  const content = mock.requests[0].json.messages[1].content;
  assert.equal(content[1].type, 'image_url');
  assert.match(content[1].image_url.url, /^data:image\/png;base64,/);
});

test('video imports reserve two requests and transcribe before extraction without automatic retries', async t => {
  const mock = await provider(t);
  let prepared = 0;
  const { alice } = await fixture(t, { aiConfig: { ...mock.config, videoEnabled: true, transcriptionModel: 'local-audio' }, prepareVideo: async sourceUrl => {
    prepared++;
    return { audio: Buffer.from('mock bounded audio bytes'), filename: 'audio.mp3', contentType: 'audio/mpeg', sourceUrl };
  } });
  const request = { kind: 'video', url: 'https://www.youtube.com/watch?v=test', useAi: true };
  assert.equal((await alice('/api/imports/preview', 'POST', { ...request, useAi: false })).status, 400);
  assert.equal(prepared, 0);
  const imported = await alice('/api/imports/preview', 'POST', request);
  assert.equal(imported.status, 200);
  assert.equal(imported.data.method, 'video');
  assert.equal(prepared, 1);
  assert.deepEqual(mock.requests.map(request => request.path), ['/v1/audio/transcriptions', '/v1/chat/completions']);
  assert.match(mock.requests[0].headers['content-type'], /multipart\/form-data; boundary=/);
  assert.match(mock.requests[0].bytes.toString(), /local-audio/);
  assert.match(mock.requests[1].json.messages[1].content, /video transcript/);
  assert.ok(imported.data.warnings.some(warning => warning.includes('only on screen')));
  assert.equal((await alice('/api/imports/status')).data.usage.userRemaining, 3);
});

test('daily per-user and instance quotas survive restart, isolate users, and deny partial video billing', async t => {
  const mock = await provider(t);
  const { alice, client, restart } = await fixture(t, { aiConfig: { ...mock.config, dailyLimit: 3, perUserDailyLimit: 2,
    videoEnabled: true, transcriptionModel: 'local-audio' }, prepareVideo: async () => { throw new Error('must not download without quota'); } });
  const request = { kind: 'text', text: prose, useAi: true };
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 200);
  assert.equal((await alice('/api/imports/preview', 'POST', { kind: 'video', url: 'https://youtu.be/test', useAi: true })).status, 429);
  assert.equal(mock.requests.length, 1);
  await restart();
  assert.equal((await alice('/api/imports/status')).data.usage.userRemaining, 1);
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 200);
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 429);
  const bob = client();
  assert.equal((await bob('/api/auth/register', 'POST', { email: 'bob@imports.test', displayName: 'Bob', password: 'b-long-test-password' })).status, 201);
  assert.equal((await bob('/api/imports/preview', 'POST', request)).status, 200);
  assert.equal((await bob('/api/imports/preview', 'POST', request)).status, 429);
  assert.equal(mock.requests.length, 3);
});

test('failed providers and invalid model output consume reserved attempts but never create records or retry', async t => {
  let count = 0;
  const mock = await provider(t, (_request, res) => {
    count++;
    if (count === 1) { res.writeHead(503); res.end('upstream-secret-detail'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ name: 'Bad output', items: [{ name: 'Invalid', reps: -3 }] }) } }] }));
  });
  const { alice, dataDir } = await fixture(t, { aiConfig: mock.config });
  const request = { kind: 'text', text: prose, useAi: true };
  const first = await alice('/api/imports/preview', 'POST', request);
  assert.equal(first.status, 502);
  assert.ok(!first.data.error.includes('upstream-secret-detail'));
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 502);
  assert.equal(count, 2);
  assert.equal((await alice('/api/imports/status')).data.usage.userRemaining, 3);
  assert.equal((await alice('/api/exercises')).data.exercises.length, 0);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'));
  assert.deepEqual(db.prepare('SELECT status,calls FROM import_attempts ORDER BY created_at').all().map(row => [row.status, row.calls]), [['failed', 1], ['failed', 1]]);
  db.close();
});

test('preview matches owned exercises locally and commit rejects foreign references atomically', async t => {
  const mock = await provider(t);
  const { alice, client } = await fixture(t, { aiConfig: mock.config });
  const existing = (await alice('/api/exercises', 'POST', { name: 'Push-up', instructions: 'My original cues.' })).data.exercise;
  const result = await alice('/api/imports/preview', 'POST', { kind: 'text', text: prose, useAi: true });
  assert.equal(result.data.draft.items[0].exerciseId, existing.id);
  const saved = await alice('/api/imports/commit', 'POST', { draft: result.data.draft });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.routine.items[0].exercise.instructions, 'My original cues.');
  const bob = client();
  await bob('/api/auth/register', 'POST', { email: 'bob@imports.test', displayName: 'Bob', password: 'b-long-test-password' });
  const before = (await bob('/api/exercises')).data.exercises.length;
  const stolen = await bob('/api/imports/commit', 'POST', { draft: { name: 'Bad import', items: [{ name: 'New first' }, { exerciseId: existing.id }] } });
  assert.equal(stolen.status, 404);
  assert.equal((await bob('/api/exercises')).data.exercises.length, before);
  assert.equal((await bob('/api/routines')).data.routines.length, 0);
});

test('provider timeout and redirect fail safely without following or retrying', async t => {
  let count = 0;
  const mock = await provider(t, (_request, res) => {
    count++;
    if (count === 1) { res.writeHead(302, { Location: 'http://127.0.0.1:1/private' }); res.end(); }
    else setTimeout(() => { if (!res.destroyed) res.end('{}'); }, 200);
  });
  const { alice } = await fixture(t, { aiConfig: { ...mock.config, timeoutMs: 100 } });
  const request = { kind: 'text', text: prose, useAi: true };
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 502);
  assert.equal((await alice('/api/imports/preview', 'POST', request)).status, 504);
  assert.equal(count, 2);
});

test('only two preview operations run at once per application instance', async t => {
  const mock = await provider(t, (_request, res) => {
    setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(generated) } }] })); }, 100);
  });
  const { alice } = await fixture(t, { aiConfig: mock.config });
  const results = await Promise.all(Array.from({ length: 3 }, () => alice('/api/imports/preview', 'POST', { kind: 'text', text: prose, useAi: true })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 429]);
  assert.equal(mock.requests.length, 2);
});

test('canceling during source preparation prevents any later provider call or quota reservation', async t => {
  const mock = await provider(t);
  let begin;
  let release;
  const started = new Promise(resolve => { begin = resolve; });
  const sourceReady = new Promise(resolve => { release = resolve; });
  const { alice, dataDir } = await fixture(t, { aiConfig: mock.config, readSource: async () => {
    begin(); await sourceReady;
    return { contentType: 'text/html', text: `<p>${prose}</p>` };
  } });
  const abort = new AbortController();
  const pending = alice.raw('/api/imports/preview', { method: 'POST', signal: abort.signal,
    body: JSON.stringify({ kind: 'url', url: 'https://example.test/workout', useAi: true }),
  });
  await started;
  abort.abort();
  await assert.rejects(pending, /abort/i);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(mock.requests.length, 0);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM import_attempts').get().count, 0);
  db.close();
});

test('canceling an in-flight transcription prevents the second extraction request', async t => {
  let begin;
  let release;
  const started = new Promise(resolve => { begin = resolve; });
  const audioReady = new Promise(resolve => { release = resolve; });
  const mock = await provider(t, async (_request, res) => {
    begin(); await audioReady;
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: prose }));
  });
  const { alice } = await fixture(t, { aiConfig: { ...mock.config, videoEnabled: true, transcriptionModel: 'local-audio' },
    prepareVideo: async () => ({ audio: Buffer.from('mock audio'), contentType: 'audio/mpeg' }),
  });
  const abort = new AbortController();
  const pending = alice.raw('/api/imports/preview', { method: 'POST', signal: abort.signal,
    body: JSON.stringify({ kind: 'video', url: 'https://youtu.be/test', useAi: true }),
  });
  await started;
  abort.abort();
  await assert.rejects(pending, /abort/i);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(mock.requests.map(request => request.path), ['/v1/audio/transcriptions']);
  assert.equal((await alice('/api/imports/status')).data.usage.userRemaining, 3, 'attempt reservations remain conservative after cancellation');
});
