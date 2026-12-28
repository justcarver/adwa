import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initLibrary, saveImportedRoutine } from '../server/library.js';
import { initCatalog, seedStarterLibrary, restoreStarterLibrary, STARTER_EXERCISES } from '../server/catalog.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function database(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY);
    INSERT INTO users(id) VALUES('alice'),('bob');`);
  initLibrary(db); initCatalog(db);
  t.after(() => db.close());
  return db;
}

test('starter catalogue contains common movements and external demonstration pages', () => {
  assert.ok(STARTER_EXERCISES.length >= 25);
  assert.equal(new Set(STARTER_EXERCISES.map(entry => entry.catalogKey)).size, STARTER_EXERCISES.length);
  for (const name of ['Push-up', 'Sit-up', 'Deadlift', 'Back squat', 'Bench press', 'Plank', 'Walk', 'Run']) {
    assert.ok(STARTER_EXERCISES.some(entry => entry.name === name), name);
  }
  for (const entry of STARTER_EXERCISES) {
    assert.ok(entry.instructions.length > 30);
    assert.equal(entry.imageUrl, '', 'third-party media is not hotlinked');
    if (entry.activityType === 'strength') {
      assert.equal(new URL(entry.demoUrl).hostname, 'www.strengthlog.com');
      assert.equal(entry.demoUrl, entry.sourceUrl);
    } else {
      assert.equal(entry.demoUrl, '');
      assert.equal(new URL(entry.sourceUrl).hostname, 'www.nhs.uk');
    }
    assert.ok(entry.tags.length > 1);
  }
  assert.ok(STARTER_EXERCISES.some(entry => entry.equipment.length === 0));
  assert.ok(STARTER_EXERCISES.some(entry => entry.tags.includes('powerlifting')));
});

test('seeding respects existing names, account ownership, edits, deletions, and explicit restore', t => {
  const db = database(t);
  db.prepare(`INSERT INTO exercises(id,user_id,name,instructions,created_at,updated_at)
    VALUES('custom','alice','push-UP','Personal instructions','before','before')`).run();
  db.exec('BEGIN');
  assert.equal(seedStarterLibrary(db, 'alice'), STARTER_EXERCISES.length - 1);
  db.exec('COMMIT');
  assert.equal(count(db, 'exercises'), STARTER_EXERCISES.length);
  assert.equal(db.prepare("SELECT instructions FROM exercises WHERE id='custom'").get().instructions, 'Personal instructions');
  assert.equal(seedStarterLibrary(db, 'alice'), 0);
  const plank = db.prepare("SELECT id FROM exercises WHERE user_id='alice' AND catalog_key='plank'").get();
  db.prepare("UPDATE exercises SET name='My special plank',instructions='My cues' WHERE id=?").run(plank.id);
  db.prepare("DELETE FROM exercises WHERE user_id='alice' AND catalog_key='deadlift'").run();
  assert.equal(seedStarterLibrary(db, 'alice'), 0, 'automatic seeding does not resurrect deleted entries');
  assert.equal(restoreStarterLibrary(db, 'alice'), 1);
  assert.equal(restoreStarterLibrary(db, 'alice'), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM exercises WHERE user_id='alice' AND catalog_key='plank'").get().n, 1);
  assert.equal(db.prepare('SELECT name,instructions FROM exercises WHERE id=?').get(plank.id).name, 'My special plank');
  assert.equal(seedStarterLibrary(db, 'bob'), STARTER_EXERCISES.length);
  assert.equal(count(db, 'exercises'), STARTER_EXERCISES.length * 2);
  const aliceIds = new Set(db.prepare("SELECT id FROM exercises WHERE user_id='alice'").all().map(row => row.id));
  assert.ok(db.prepare("SELECT id FROM exercises WHERE user_id='bob'").all().every(row => !aliceIds.has(row.id)));
});

test('old library schema gains demonstration/source fields without losing existing data', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES('alice');
    CREATE TABLE exercises(id TEXT PRIMARY KEY,user_id TEXT,name TEXT,instructions TEXT,
      tags TEXT DEFAULT '[]',equipment TEXT DEFAULT '[]',image_url TEXT DEFAULT '',source_url TEXT DEFAULT '',
      created_at TEXT,updated_at TEXT);
    CREATE TABLE routines(id TEXT PRIMARY KEY,user_id TEXT,name TEXT,description TEXT DEFAULT '',tags TEXT DEFAULT '[]',created_at TEXT,updated_at TEXT);
    INSERT INTO exercises(id,user_id,name,instructions,created_at,updated_at) VALUES('old','alice','Old custom exercise','Keep these cues','then','then');
    INSERT INTO routines(id,user_id,name,created_at,updated_at) VALUES('oldroutine','alice','Old routine','then','then');`);
  initLibrary(db); initLibrary(db); initCatalog(db);
  const old = db.prepare("SELECT * FROM exercises WHERE id='old'").get();
  assert.equal(old.instructions, 'Keep these cues');
  assert.equal(old.demo_url, '');
  assert.equal(old.catalog_key, null);
  assert.equal(db.prepare("SELECT source_url FROM routines WHERE id='oldroutine'").get().source_url, '');
  seedStarterLibrary(db, 'alice');
  assert.equal(count(db, 'exercises'), STARTER_EXERCISES.length + 1);
});

test('reviewed imports commit atomically, preserve sources, and reuse owned definitions', t => {
  const db = database(t);
  seedStarterLibrary(db, 'alice'); seedStarterLibrary(db, 'bob');
  const own = db.prepare("SELECT * FROM exercises WHERE user_id='alice' AND catalog_key='push-up'").get();
  const foreign = db.prepare("SELECT id FROM exercises WHERE user_id='bob' LIMIT 1").get();
  const before = count(db, 'exercises');
  assert.throws(() => saveImportedRoutine(db, { id: 'alice' }, {
    name: 'Never saved', items: [{ name: 'New from import' }, { exerciseId: foreign.id }],
  }, fail), error => error.status === 404);
  assert.equal(count(db, 'exercises'), before);
  assert.equal(count(db, 'routines'), 0);
  assert.throws(() => saveImportedRoutine(db, { id: 'alice' }, {
    name: 'Invalid later prescription', items: [{ name: 'Would otherwise be created' }, { name: 'Invalid', reps: -1 }],
  }, fail), error => error.status === 400);
  assert.equal(count(db, 'exercises'), before);

  const routine = saveImportedRoutine(db, { id: 'alice' }, {
    name: 'Reviewed workout', sourceUrl: 'https://example.test/workout', tags: ['home'], items: [
      { exerciseId: own.id, name: 'Do not overwrite', instructions: 'AI changes ignored', sets: 2, reps: 12 },
      { name: 'New move', equipment: ['dumbbell'], demoUrl: 'https://example.test/demo', reps: 8, weightKg: 0 },
      { name: 'NEW MOVE', durationSeconds: 45, notes: 'Different prescription, same definition' },
    ],
  }, fail);
  assert.equal(routine.sourceUrl, 'https://example.test/workout');
  assert.equal(routine.items[0].exercise.name, own.name);
  assert.equal(routine.items[0].exercise.instructions, own.instructions);
  assert.equal(routine.items[1].exerciseId, routine.items[2].exerciseId);
  assert.equal(routine.items[1].exercise.sourceUrl, routine.sourceUrl);
  assert.equal(routine.items[1].exercise.demoUrl, 'https://example.test/demo');
  assert.equal(routine.items[1].weightKg, 0);
  assert.equal(routine.items[2].reps, null);
  assert.equal(routine.items[2].durationSeconds, 45);
  assert.equal(count(db, 'exercises'), before + 1);
  assert.throws(() => saveImportedRoutine(db, { id: 'alice' }, { name: 'Too long', items: Array.from({ length: 51 }, () => ({ name: 'Move' })) }, fail), error => error.status === 400);
  assert.throws(() => saveImportedRoutine(db, { id: 'alice' }, { name: 'Unsafe demo', items: [{ name: 'Move', demoUrl: 'javascript:alert(1)' }] }, fail), error => error.status === 400);
  assert.equal(count(db, 'exercises'), before + 1);
});

test('new and existing accounts receive the starter library once through the HTTP app', async t => {
  const { createApp } = await import('../server/app.js');
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-catalog-'));
  let app;
  let base;
  let cookie = '';
  async function start(seedCatalog = true) {
    app = createApp({ dataDir, allowSignup: true, seedCatalog });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  async function request(route, method = 'GET', body) {
    const response = await fetch(base + route, { method, headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, data: await response.json() };
  }
  t.after(async () => { await app?.close(); await rm(dataDir, { recursive: true, force: true }); });
  await start(false);
  await request('/api/auth/register', 'POST', { email: 'old@example.test', password: 'starter-password-123', displayName: 'Old owner' });
  const custom = (await request('/api/exercises', 'POST', { name: 'Push-up', instructions: 'Personal cue' })).data.exercise;
  await app.close(); await start();
  let exercises = (await request('/api/exercises')).data.exercises;
  assert.equal(exercises.length, STARTER_EXERCISES.length);
  assert.equal(exercises.find(row => row.id === custom.id).instructions, 'Personal cue');
  const plank = exercises.find(row => row.catalogKey === 'plank');
  await request(`/api/exercises/${plank.id}`, 'PUT', { ...plank, name: 'My plank', instructions: 'Edited', demoUrl: 'https://example.test/my-demo' });
  const deadlift = exercises.find(row => row.catalogKey === 'deadlift');
  assert.equal((await request(`/api/exercises/${deadlift.id}`, 'DELETE')).status, 200);
  await app.close(); await start();
  exercises = (await request('/api/exercises')).data.exercises;
  assert.equal(exercises.length, STARTER_EXERCISES.length - 1);
  assert.equal(exercises.find(row => row.id === plank.id).name, 'My plank');
  assert.equal((await request('/api/catalog')).data.count, STARTER_EXERCISES.length);
  assert.deepEqual((await request('/api/catalog/restore', 'POST', {})).data, { added: 1 });
  assert.deepEqual((await request('/api/catalog/restore', 'POST', {})).data, { added: 0 });
  assert.equal((await request('/api/exercises?equipment=barbell')).data.exercises.some(row => row.name === 'Deadlift'), true);
  assert.ok((await request('/api/exercises?excludeEquipment=barbell,dumbbell')).data.exercises.every(row => !row.equipment.includes('barbell') && !row.equipment.includes('dumbbell')));
  const firstIds = new Set((await request('/api/exercises')).data.exercises.map(row => row.id));
  await request('/api/auth/register', 'POST', { email: 'new@example.test', password: 'starter-password-123', displayName: 'New owner' });
  const second = (await request('/api/exercises')).data.exercises;
  assert.equal(second.length, STARTER_EXERCISES.length);
  assert.ok(second.every(row => !firstIds.has(row.id)));
  assert.equal((await request('/api/exercises')).data.exercises.find(row => row.catalogKey === 'plank').name, 'Plank');
});
