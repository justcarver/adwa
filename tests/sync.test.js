import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.js';
import { STARTER_EXERCISES, seedStarterLibrary } from '../server/catalog.js';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-sync-'));
  const app = createApp({ dataDir, allowSignup: true, seedCatalog: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  async function client(name) {
    let cookie = '';
    const request = async (path, method = 'GET', value) => {
      const response = await fetch(base + path, { method, headers: { ...(cookie ? { cookie } : {}), ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, body: await response.json() };
    };
    const registration = await request('/api/auth/register', 'POST', { email: `${name}@sync.test`, displayName: name, password: 'a-long-sync-password' });
    assert.equal(registration.status, 201);
    const user = registration.body.user;
    const clientId = randomUUID();
    const envelope = operations => ({ ownerId: user.id, clientId, operations });
    return { request, user, clientId, envelope, cookie: () => cookie,
      push: operations => request('/api/sync/push', 'POST', envelope(operations)),
      bootstrap: async () => (await request('/api/sync/bootstrap')).body };
  }
  return { app, dataDir, base, alice: await client('alice'), bob: await client('bob') };
}

function op(entity, action, entityId, baseRevision, value) { return { id: randomUUID(), entity, action, entityId, baseRevision, ...(value === undefined ? {} : { value }) }; }
const session = exerciseId => ({ title: 'Logged effort', performedAt: '2026-11-23T23:00:00Z', localDate: '2026-11-23',
  items: [{ id: randomUUID(), exerciseId, sets: [{ id: randomUUID(), weightKg: 100, reps: 5, completed: true }] }] });

test('sync bootstrap isolates owners and normal HTTP changes participate in revisions/tombstones', async t => {
  const { alice, bob } = await fixture(t);
  const exercise = (await alice.request('/api/exercises', 'POST', { name: 'Deadlift' })).body.exercise;
  assert.equal(exercise.revision, 1);
  assert.equal((await alice.bootstrap()).exercises.length, 1);
  assert.equal((await bob.bootstrap()).exercises.length, 0);
  const changed = (await alice.request(`/api/exercises/${exercise.id}`, 'PUT', { ...exercise, name: 'My deadlift' })).body.exercise;
  assert.equal(changed.revision, 2);
  const conflict = (await alice.push([op('exercise', 'upsert', exercise.id, 1, { ...exercise, name: 'Offline edit' })])).body.results[0];
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.revision, 2);
  assert.equal(conflict.serverRecord.name, 'My deadlift');
  const resolved = (await alice.push([op('exercise', 'upsert', exercise.id, 2, { ...exercise, name: 'Explicit local choice' })])).body.results[0];
  assert.equal(resolved.status, 'applied'); assert.equal(resolved.revision, 3);
  await alice.request(`/api/exercises/${exercise.id}`, 'DELETE');
  const deleted = (await alice.push([op('exercise', 'upsert', exercise.id, 3, exercise)])).body.results[0];
  assert.equal(deleted.status, 'conflict'); assert.equal(deleted.revision, 4); assert.equal(deleted.serverRecord, null);
  const restored = (await alice.push([op('exercise', 'upsert', exercise.id, 4, exercise)])).body.results[0];
  assert.equal(restored.status, 'applied'); assert.equal(restored.revision, 5);
  const wrongOwner = await bob.request('/api/sync/push', 'POST', alice.envelope([op('exercise', 'upsert', randomUUID(), 0, { name: 'Must not upload' })]));
  assert.equal(wrongOwner.status, 403);
  assert.equal((await bob.bootstrap()).exercises.length, 0);
});

test('lost response retries replay receipts and never duplicate completed workouts or totals', async t => {
  const { alice, base, dataDir } = await fixture(t);
  const exercise = (await alice.request('/api/exercises', 'POST', { name: 'Run', activityType: 'run' })).body.exercise;
  const id = randomUUID();
  const value = session(exercise.id); value.items[0].sets = [{ id: randomUUID(), distanceMeters: 5000, durationSeconds: 1500, steps: 6000 }];
  const operation = op('session', 'upsert', id, 0, value);
  const body = JSON.stringify(alice.envelope([operation]));
  await new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/api/sync/push`, { method: 'POST', headers: { cookie: alice.cookie(), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      // Server commit has happened, but the client never receives/parses its ack.
      response.destroy(); resolve();
    });
    req.on('error', reject); req.end(body);
  });
  const replay = (await alice.push([operation])).body.results[0];
  assert.equal(replay.status, 'duplicate'); assert.equal(replay.record.id, id);
  const snapshot = await alice.bootstrap();
  assert.equal(snapshot.sessions.length, 1);
  const { summary, records } = (await alice.request('/api/records')).body;
  assert.equal(summary.sessionCount, 1); assert.equal(summary.totalDistanceMeters, 5000);
  assert.equal(records[0].fastestTimes[0].durationSeconds, 1500);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_receipts').get().n, 1); db.close();
  const reuse = (await alice.push([{ ...operation, value: { ...value, title: 'Different content under same op ID' } }])).body.results[0];
  assert.equal(reuse.status, 'invalid'); assert.equal((await alice.bootstrap()).sessions.length, 1);
});

test('ordered offline creation preserves references; invalid operations block dependent writes', async t => {
  const { alice, bob } = await fixture(t);
  const exerciseId = randomUUID(), routineId = randomUUID(), scheduleId = randomUUID();
  const operations = [
    op('exercise', 'upsert', exerciseId, 0, { name: 'Walk', activityType: 'walk' }),
    op('routine', 'upsert', routineId, 0, { name: 'Evening walk', items: [{ exerciseId, sets: 1, distanceMeters: 2000, steps: 2500 }] }),
    op('schedule', 'upsert', scheduleId, 0, { routineId, title: 'Tomorrow walk', scheduledDate: '2026-11-24' }),
    op('session', 'upsert', randomUUID(), 0, { ...session(exerciseId), scheduleId, items: [{ exerciseId, sets: [{ steps: 2600, distanceMeters: 2100, durationSeconds: 1500 }] }] }),
  ];
  const results = (await alice.push(operations)).body.results;
  assert.deepEqual(results.map(result => result.status), ['applied', 'applied', 'applied', 'applied']);
  assert.equal(results[2].record.routineSnapshot.items[0].distanceMeters, 2000);
  assert.equal(results[3].record.items[0].exerciseSnapshot.activityType, 'walk');
  const foreign = (await bob.request('/api/exercises', 'POST', { name: 'Private' })).body.exercise;
  const bad = (await alice.push([
    op('session', 'upsert', randomUUID(), 0, session(foreign.id)),
    op('schedule', 'upsert', randomUUID(), 0, { title: 'Not yet', scheduledDate: '2026-11-25' }),
  ])).body.results;
  assert.deepEqual(bad.map(result => result.status), ['invalid', 'blocked']);
  assert.equal((await alice.bootstrap()).sessions.length, 1);
  assert.equal((await alice.bootstrap()).schedules.length, 1);
  const noDelete = (await alice.push([op('exercise', 'delete', exerciseId, 1)])).body.results[0];
  assert.equal(noDelete.status, 'invalid'); assert.match(noDelete.error, /routines/);
});

test('mutation and receipt commit atomically even when receipt insertion fails', async t => {
  const { alice, dataDir } = await fixture(t);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'));
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON sync_receipts BEGIN SELECT RAISE(ABORT,'receipt failure fixture'); END");
  const operation = op('exercise', 'upsert', randomUUID(), 0, { name: 'Atomic create' });
  assert.equal((await alice.push([operation])).status, 500);
  assert.equal((await alice.bootstrap()).exercises.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sync_receipts').get().n, 0);
  db.exec('DROP TRIGGER fail_receipt');
  const retried = (await alice.push([operation])).body.results[0];
  assert.equal(retried.status, 'applied'); assert.equal(retried.revision, 1);
  assert.equal((await alice.bootstrap()).exercises.length, 1);
});

test('walk/run upgrade adds activities once without restoring deleted old starters', async t => {
  const { alice, dataDir } = await fixture(t);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'));
  try {
    seedStarterLibrary(db, alice.user.id);
    db.prepare('DELETE FROM activity_starter_users WHERE user_id=?').run(alice.user.id);
    db.prepare("DELETE FROM exercises WHERE user_id=? AND catalog_key IN('walk','run','deadlift')").run(alice.user.id);
    assert.equal(seedStarterLibrary(db, alice.user.id), 2);
    assert.equal(seedStarterLibrary(db, alice.user.id), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM exercises WHERE user_id=?').get(alice.user.id).n, STARTER_EXERCISES.length - 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM exercises WHERE user_id=? AND catalog_key='deadlift'").get(alice.user.id).n, 0);
    db.prepare("DELETE FROM exercises WHERE user_id=? AND catalog_key='walk'").run(alice.user.id);
    assert.equal(seedStarterLibrary(db, alice.user.id), 0, 'deleted activity is not resurrected at every startup');
  } finally { db.close(); }
});
