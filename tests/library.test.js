import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request as httpRequest } from 'node:http';
import { createApp } from '../server/app.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6O4sAAAAASUVORK5CYII=';

async function start(dataDir, mediaQuotaBytes = 0) {
  const app = createApp({ dataDir, mediaQuotaBytes, allowSignup: true, seedCatalog: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}` };
}

function client(app) {
  let cookie = '';
  return async function request(route, method = 'GET', body) {
    const response = await fetch(`${app.base}${route}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    const type = response.headers.get('content-type') || '';
    return { status: response.status, headers: response.headers,
      data: type.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
}

async function fixture(t, mediaQuotaBytes = 0) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'adwa-library-'));
  let app = await start(dataDir, mediaQuotaBytes);
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const alice = client(app);
  const bob = client(app);
  assert.equal((await alice('/api/auth/register', 'POST', { email: 'alice@example.test', password: 'alice-password-1', displayName: 'Alice' })).status, 201);
  assert.equal((await bob('/api/auth/register', 'POST', { email: 'bob@example.test', password: 'bob-password-1', displayName: 'Bob' })).status, 201);
  return { alice, bob, dataDir, base: app.base, restart: async () => {
    await app.close();
    app = await start(dataDir);
    return client(app);
  } };
}

test('exercise CRUD, search, equipment exclusions, validation, and owner isolation', async t => {
  const { alice, bob } = await fixture(t);
  const pushupResponse = await alice('/api/exercises', 'POST', {
    name: 'Push-up', instructions: 'Keep your core tight.', tags: ['Upper body', 'Home', 'home'], equipment: [],
    sourceUrl: 'https://example.test/push-up',
  });
  assert.equal(pushupResponse.status, 201);
  const pushup = pushupResponse.data.exercise;
  assert.deepEqual(pushup.tags, ['Upper body', 'Home']);
  assert.deepEqual(pushup.equipment, []);
  assert.ok(pushup.createdAt);
  const press = (await alice('/api/exercises', 'POST', {
    name: 'Press', tags: ['Upper body'], equipment: ['Dumbbells', 'Bench'],
  })).data.exercise;
  assert.equal((await alice('/api/exercises?q=CORE')).data.exercises[0].id, pushup.id);
  assert.equal((await alice('/api/exercises?equipment=DUMBBELLS')).data.exercises[0].id, press.id);
  assert.equal((await alice('/api/exercises?tag=home')).data.exercises[0].id, pushup.id);
  assert.deepEqual((await alice('/api/exercises?excludeEquipment=bench,barbell')).data.exercises.map(x => x.id), [pushup.id]);
  assert.equal((await alice('/api/exercises?q=no-match')).data.exercises.length, 0);
  assert.equal((await bob('/api/exercises')).data.exercises.length, 0);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    assert.equal((await bob(`/api/exercises/${pushup.id}`, method, method === 'PUT' ? { name: 'Stolen' } : undefined)).status, 404);
  }
  assert.equal((await alice('/api/exercises', 'POST', { name: '' })).status, 400);
  assert.equal((await alice('/api/exercises', 'POST', { name: 'Bad', imageUrl: 'javascript:alert(1)' })).status, 400);
  assert.equal((await alice('/api/exercises', 'POST', { name: 'Bad', sourceUrl: 'file:///etc/passwd' })).status, 400);
  assert.equal((await alice('/api/exercises', 'POST', { name: 'Bad', equipment: 'Dumbbell' })).status, 400);
  const edited = await alice(`/api/exercises/${pushup.id}`, 'PUT', { name: 'Incline push-up', instructions: 'Hands on a stable surface.' });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.exercise.name, 'Incline push-up');
  assert.equal(edited.data.exercise.createdAt, pushup.createdAt);
  assert.equal((await alice(`/api/exercises/${press.id}`, 'DELETE')).status, 200);
  assert.equal((await alice(`/api/exercises/${press.id}`)).status, 404);
});

test('routine prescriptions preserve order and nulls; invalid updates leave originals intact', async t => {
  const { alice, bob } = await fixture(t);
  const squat = (await alice('/api/exercises', 'POST', { name: 'Squat' })).data.exercise;
  const plank = (await alice('/api/exercises', 'POST', { name: 'Plank' })).data.exercise;
  const foreign = (await bob('/api/exercises', 'POST', { name: 'Private Bob exercise' })).data.exercise;
  const response = await alice('/api/routines', 'POST', {
    name: 'Home circuit', description: 'A simple full body session', tags: ['Quick'], items: [
      { exerciseId: squat.id, sets: 4, reps: 12, weightKg: 0, notes: 'Slow descent' },
      { exerciseId: plank.id, sets: 3, durationSeconds: 45 },
      { exerciseId: squat.id, sets: 1, reps: 20 },
    ],
  });
  assert.equal(response.status, 201);
  const routine = response.data.routine;
  assert.deepEqual(routine.items.map(x => x.exerciseId), [squat.id, plank.id, squat.id]);
  assert.equal(routine.items[0].weightKg, 0);
  assert.equal(routine.items[0].durationSeconds, null);
  assert.equal(routine.items[1].reps, null);
  assert.equal(routine.items[1].exercise.name, 'Plank');
  assert.equal((await alice('/api/routines?q=QUICK')).data.routines[0].id, routine.id);
  assert.equal((await bob('/api/routines')).data.routines.length, 0);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    assert.equal((await bob(`/api/routines/${routine.id}`, method, method === 'PUT' ? { name: 'Stolen' } : undefined)).status, 404);
  }
  assert.equal((await alice(`/api/routines/${routine.id}`, 'PUT', {
    name: 'Should never persist', items: [{ exerciseId: plank.id }, { exerciseId: foreign.id }],
  })).status, 400);
  assert.deepEqual((await alice(`/api/routines/${routine.id}`)).data.routine, routine);
  assert.equal((await alice('/api/routines', 'POST', { name: 'Invalid', items: [{ exerciseId: squat.id, reps: '10' }] })).status, 400);
  assert.equal((await alice('/api/routines', 'POST', { name: 'Invalid', items: [{ exerciseId: squat.id, durationSeconds: 0 }] })).status, 400);
  assert.equal((await alice('/api/routines', 'POST', { name: 'Invalid', items: [{ exerciseId: squat.id, weightKg: -1 }] })).status, 400);
  assert.equal((await alice(`/api/exercises/${squat.id}`, 'DELETE')).status, 409);
  const edited = await alice(`/api/routines/${routine.id}`, 'PUT', {
    name: 'Timed core', description: 'Updated', items: [{ exerciseId: plank.id, sets: 2, durationSeconds: 60, weightKg: 2.5 }],
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.routine.items.length, 1);
  assert.equal(edited.data.routine.items[0].exerciseId, plank.id);
  assert.equal(edited.data.routine.createdAt, routine.createdAt);
  assert.equal((await alice(`/api/exercises/${squat.id}`, 'DELETE')).status, 200);
  assert.equal((await alice(`/api/routines/${routine.id}`, 'DELETE')).status, 200);
  assert.equal((await alice(`/api/exercises/${plank.id}`, 'DELETE')).status, 200);
  assert.equal((await alice('/api/routines', 'POST', { name: 'An empty draft' })).status, 201);
});

test('uploaded media is private, typed, validated, and survives restart with library records', async t => {
  const { alice, bob, restart } = await fixture(t);
  const upload = await alice('/api/media', 'POST', { filename: '../../escape.png', data: PNG });
  assert.equal(upload.status, 201);
  assert.match(upload.data.url, /^\/api\/media\/[a-f0-9-]+$/);
  const image = await alice(upload.data.url);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.match(image.headers.get('cache-control'), /private/);
  assert.deepEqual(image.data, Buffer.from(PNG, 'base64'));
  assert.equal((await bob(upload.data.url)).status, 404);
  assert.equal((await bob('/api/exercises', 'POST', { name: 'Invalid image', imageUrl: upload.data.url })).status, 400);
  for (const data of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64'), '@@@@', 'AAAA=AAA', 'YWJj\n']) {
    assert.equal((await alice('/api/media', 'POST', { filename: 'fake.png', data })).status, 400);
  }
  // Exercise the full accepted request size, including a long base64 string.
  const largePng = Buffer.alloc(5 * 1024 * 1024);
  Buffer.from(PNG, 'base64').copy(largePng);
  const largeUpload = await alice('/api/media', 'POST', { filename: 'limit.png', data: largePng.toString('base64') });
  assert.equal(largeUpload.status, 201);
  assert.equal((await alice(largeUpload.data.url)).data.length, largePng.length);
  assert.equal((await alice('/api/media', 'POST', { filename: 'large.png', data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') })).status, 413);
  const exercise = (await alice('/api/exercises', 'POST', { name: 'Image example', imageUrl: upload.data.url })).data.exercise;
  const routine = (await alice('/api/routines', 'POST', { name: 'Saved routine', items: [{ exerciseId: exercise.id, reps: 8 }] })).data.routine;
  const returned = await restart();
  assert.equal((await returned('/api/auth/login', 'POST', { email: 'alice@example.test', password: 'alice-password-1' })).status, 200);
  assert.equal((await returned(`/api/exercises/${exercise.id}`)).data.exercise.imageUrl, upload.data.url);
  assert.equal((await returned(`/api/routines/${routine.id}`)).data.routine.items[0].reps, 8);
  assert.deepEqual((await returned(upload.data.url)).data, Buffer.from(PNG, 'base64'));
});

test('a routine deleted while its update body arrives returns 404 without orphaned items', async t => {
  const { alice, base } = await fixture(t);
  const exercise = (await alice('/api/exercises', 'POST', { name: 'Squat' })).data.exercise;
  const routine = (await alice('/api/routines', 'POST', { name: 'A draft', items: [{ exerciseId: exercise.id }] })).data.routine;
  const login = await alice('/api/auth/login', 'POST', { email: 'alice@example.test', password: 'alice-password-1' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  let pending;
  const responsePromise = new Promise((resolve, reject) => {
    pending = httpRequest(`${base}/api/routines/${routine.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie, Expect: '100-continue' },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) }));
      response.on('error', reject);
    });
    pending.on('error', reject);
    pending.setTimeout(5000, () => pending.destroy(new Error('Slow-body regression request timed out.')));
  });
  try {
    // Node emits 100 Continue before invoking the request handler. Waiting for
    // it lets the handler check the existing routine and await its JSON body.
    const ready = new Promise((resolve, reject) => { pending.once('continue', resolve); pending.once('error', reject); });
    pending.flushHeaders();
    await ready;
    assert.equal((await alice(`/api/routines/${routine.id}`, 'DELETE')).status, 200);
    pending.end(JSON.stringify({ name: 'Concurrent update', items: [{ exerciseId: exercise.id, sets: 2 }] }));
    const response = await responsePromise;
    assert.equal(response.status, 404);
    assert.match(response.data.error, /not found/i);
    assert.equal((await alice('/api/routines')).data.routines.length, 0);
    assert.equal((await alice(`/api/exercises/${exercise.id}`, 'DELETE')).status, 200);
  } finally {
    pending.destroy();
  }
});

test('media quota counts concurrent uploads independently per account and removes rejected files', async t => {
  const { alice, bob, dataDir } = await fixture(t, Buffer.from(PNG, 'base64').length);
  const upload = request => request('/api/media', 'POST', { filename: 'photo.png', data: PNG });
  const results = await Promise.all([upload(alice), upload(alice)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 413]);
  assert.equal((await upload(bob)).status, 201);
  assert.equal((await readdir(path.join(dataDir, 'uploads'))).length, 2);
  assert.equal((await alice(results.find(r => r.status === 201).data.url)).status, 200);
});
