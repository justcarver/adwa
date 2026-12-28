import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { applyLibraryMutation, getExercise, getRoutine, initLibrary } from '../server/library.js';
import { initRevisions, markRevision, versionState } from '../server/revisions.js';
import { initTraining, applyTrainingMutation, getSchedule, getSession, listSchedules, listSessions, handleTraining } from '../server/training.js';
import { computeRecords, computeSummary } from '../web/record-metrics.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const alice = { id: 'alice' };
const bob = { id: 'bob' };

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES('alice'),('bob'); CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL);");
  initRevisions(db); initLibrary(db); initTraining(db);
  t.after(() => db.close());
  const exercise = (name, user = alice) => {
    const id = randomUUID();
    db.prepare(`INSERT INTO exercises(id,user_id,name,instructions,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
      .run(id, user.id, name, `${name} original instructions`, '2026-01-01', '2026-01-01');
    return id;
  };
  const strength = exercise('Deadlift');
  const run = exercise('Run');
  const other = exercise('Bob private exercise', bob);
  const routine = randomUUID();
  db.prepare(`INSERT INTO routines(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)`).run(routine, alice.id, 'Strength day', '2026-01-01', '2026-01-01');
  db.prepare(`INSERT INTO routine_items(id,routine_id,exercise_id,position,sets,reps,weight_kg) VALUES(?,?,?,?,?,?,?)`)
    .run(randomUUID(), routine, strength, 0, 3, 5, 100);
  function mutate(entity, action, id = randomUUID(), value = {}, user = alice) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const apply = entity === 'exercise' || entity === 'routine' ? applyLibraryMutation : applyTrainingMutation;
      const result = apply(db, user, entity, action, id, value, fail);
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const session = (items, overrides = {}) => ({
    title: 'Completed workout', performedAt: '2026-11-23T19:00:00-05:00', localDate: '2026-11-23', items, ...overrides,
  });
  return { db, exercise, strength, run, other, routine, mutate, session };
}

test('planning validates real local dates/times and preserves routine snapshots through template changes', t => {
  const { db, routine, strength, mutate } = fixture(t);
  const plan = mutate('schedule', 'upsert', undefined, { routineId: routine, scheduledDate: '2028-02-29', scheduledTime: '07:30' });
  assert.equal(plan.title, 'Strength day');
  assert.equal(plan.scheduledDate, '2028-02-29');
  assert.equal(plan.revision, 1);
  assert.equal(plan.routineSnapshot.items[0].reps, 5);
  assert.equal(plan.routineSnapshot.items[0].exercise.name, 'Deadlift');
  db.prepare('UPDATE routines SET name=? WHERE id=?').run('Renamed template', routine);
  db.prepare('UPDATE exercises SET name=? WHERE id=?').run('Renamed movement', strength);
  db.prepare('DELETE FROM routines WHERE id=?').run(routine);
  const edited = mutate('schedule', 'upsert', plan.id, { scheduledDate: '2028-03-01', status: 'skipped' });
  assert.equal(edited.revision, 2);
  assert.equal(edited.routineSnapshot.name, 'Strength day');
  assert.equal(edited.routineSnapshot.items[0].exercise.name, 'Deadlift');
  for (const scheduledDate of ['2026-02-29', '2026-04-31', '2026-00-01', '2026-13-01', '0000-01-01', '2026-1-01']) {
    assert.throws(() => mutate('schedule', 'upsert', undefined, { title: 'Bad date', scheduledDate }), { status: 400 });
  }
  assert.throws(() => mutate('schedule', 'upsert', undefined, { title: 'Bad time', scheduledDate: '2026-11-23', scheduledTime: '24:00' }), { status: 400 });
  assert.throws(() => mutate('schedule', 'upsert', undefined, { title: 'Bad status', scheduledDate: '2026-11-23', status: 'maybe' }), { status: 400 });
  assert.equal(listSchedules(db, alice.id).length, 1);
});

test('schedule and session ownership is enforced without trusting submitted snapshots', t => {
  const { db, routine, strength, other, mutate, session } = fixture(t);
  const plan = mutate('schedule', 'upsert', undefined, { title: 'Alice plan', routineId: routine, scheduledDate: '2026-11-23' });
  assert.throws(() => mutate('schedule', 'upsert', undefined, { title: 'Stolen', routineId: routine, scheduledDate: '2026-11-23' }, bob), { status: 404 });
  assert.throws(() => mutate('schedule', 'delete', plan.id, null, bob), { status: 404 });
  assert.throws(() => getSchedule(db, bob.id, plan.id, fail), { status: 404 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: other, exerciseSnapshot: { name: 'Forged public exercise' }, sets: [{ reps: 10 }] }])), { status: 404 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: other, sets: [{ reps: 10 }] }], { scheduleId: plan.id }), bob), { status: 404 });
  const log = mutate('session', 'upsert', undefined, session([{ exerciseId: strength, exerciseName: 'Forged title', exerciseSnapshot: { name: 'Forged snapshot' }, sets: [{ reps: 5, weightKg: 90 }] }]));
  assert.equal(log.exerciseName, undefined);
  assert.equal(log.items[0].exerciseName, 'Deadlift');
  assert.equal(log.items[0].exerciseSnapshot.name, 'Deadlift');
  assert.throws(() => mutate('session', 'delete', log.id, null, bob), { status: 404 });
  assert.throws(() => getSession(db, bob.id, log.id, fail), { status: 404 });
  assert.equal(listSessions(db, bob.id).length, 0);
  assert.equal(listSessions(db, alice.id).length, 1);
});

test('completed history uses the owned plan snapshot and survives exercise, template, and schedule deletion', t => {
  const { db, strength, routine, mutate, session } = fixture(t);
  const plan = mutate('schedule', 'upsert', undefined, { routineId: routine, scheduledDate: '2026-11-23' });
  db.prepare('DELETE FROM routines WHERE id=?').run(routine);
  db.prepare('DELETE FROM exercises WHERE id=?').run(strength);
  const log = mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [{ reps: 4, weightKg: 80 }] }], { scheduleId: plan.id }));
  assert.equal(log.items[0].exerciseSnapshot.name, 'Deadlift');
  assert.equal(log.items[0].exerciseSnapshot.instructions, 'Deadlift original instructions');
  mutate('schedule', 'delete', plan.id);
  const corrected = mutate('session', 'upsert', log.id, { ...log, items: [{ ...log.items[0], exerciseSnapshot: { name: 'Never trusted' }, sets: [{ reps: 6, weightKg: 85 }] }] });
  assert.equal(corrected.items[0].exerciseName, 'Deadlift');
  assert.equal(corrected.scheduleId, plan.id);
  assert.equal(corrected.revision, 2);
  assert.equal(corrected.items[0].sets[0].reps, 6);
  assert.equal(listSessions(db, alice.id).length, 1);
  assert.equal(computeRecords(listSessions(db, alice.id))[0].maxWeight.value, 85);
});

test('offline completed logs select trusted cached exercise versions despite later rename or deletion', t => {
  const { db, routine, strength, other, mutate, session } = fixture(t);
  const cached = getExercise(db, alice.id, strength, fail);
  db.prepare('UPDATE exercises SET name=?,instructions=? WHERE id=?').run('Changed on another device', 'Changed cues', strength);
  markRevision(db, alice.id, 'exercise', strength);
  assert.equal(getExercise(db, alice.id, strength, fail).revision, 2);
  const logged = mutate('session', 'upsert', undefined, session([{
    exerciseId: strength, exerciseSnapshot: { ...cached, name: 'Forged submitted name', instructions: 'Forged cues' }, sets: [{ reps: 5 }],
  }]));
  assert.equal(logged.items[0].exerciseName, 'Deadlift');
  assert.equal(logged.items[0].exerciseSnapshot.instructions, 'Deadlift original instructions');
  assert.equal(logged.items[0].exerciseSnapshot.revision, 1);
  db.prepare('DELETE FROM routines WHERE id=?').run(routine);
  db.prepare('DELETE FROM exercises WHERE id=?').run(strength);
  markRevision(db, alice.id, 'exercise', strength, { deleted: true });
  const afterDeletion = mutate('session', 'upsert', undefined, session([{ exerciseId: strength, exerciseSnapshot: cached, sets: [{ reps: 7 }] }]));
  assert.equal(afterDeletion.items[0].exerciseName, 'Deadlift');
  assert.equal(afterDeletion.items[0].exerciseSnapshot.revision, 1);
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, exerciseSnapshot: { id: strength, revision: 999 }, sets: [{ reps: 5 }] }])), { status: 409 });
  const foreign = getExercise(db, bob.id, other, fail);
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: other, exerciseSnapshot: foreign, sets: [{ reps: 5 }] }])), { status: 409 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, exerciseSnapshot: foreign, sets: [{ reps: 5 }] }])), { status: 409 });
  assert.equal(listSessions(db, alice.id).length, 2);
});

test('offline plans reconstruct trusted cached routine prescriptions after the live template is edited/deleted', t => {
  const { db, routine, strength, mutate } = fixture(t);
  const cached = getRoutine(db, alice.id, routine, fail);
  db.prepare('UPDATE routines SET name=? WHERE id=?').run('New live routine', routine);
  db.prepare('UPDATE routine_items SET sets=10,reps=99 WHERE routine_id=?').run(routine);
  markRevision(db, alice.id, 'routine', routine);
  getRoutine(db, alice.id, routine, fail);
  db.prepare('DELETE FROM routines WHERE id=?').run(routine);
  markRevision(db, alice.id, 'routine', routine, { deleted: true });
  db.prepare('DELETE FROM exercises WHERE id=?').run(strength);
  markRevision(db, alice.id, 'exercise', strength, { deleted: true });
  const submitted = structuredClone(cached);
  submitted.name = 'Forged title';
  submitted.items[0].sets = 100;
  submitted.items[0].reps = 9999;
  submitted.items[0].exercise.name = 'Forged movement';
  const plan = mutate('schedule', 'upsert', undefined, { routineId: routine, routineSnapshot: submitted, scheduledDate: '2026-11-24' });
  assert.equal(plan.title, 'Strength day');
  assert.equal(plan.routineSnapshot.items[0].sets, 3);
  assert.equal(plan.routineSnapshot.items[0].reps, 5);
  assert.equal(plan.routineSnapshot.items[0].exercise.name, 'Deadlift');
  assert.throws(() => mutate('schedule', 'upsert', undefined, { routineId: routine, routineSnapshot: { id: routine, revision: 999 }, scheduledDate: '2026-11-24' }), { status: 409 });
});

test('cached routine children can select the owned exercise revision exposed under an unchanged parent revision', t => {
  const { db, routine, strength, mutate } = fixture(t);
  const first = getRoutine(db, alice.id, routine, fail);
  db.prepare('UPDATE exercises SET name=? WHERE id=?').run('Exercise seen while offline', strength);
  markRevision(db, alice.id, 'exercise', strength);
  const cached = getRoutine(db, alice.id, routine, fail);
  assert.equal(cached.revision, first.revision);
  assert.equal(cached.items[0].exercise.revision, 2);
  db.prepare('UPDATE exercises SET name=? WHERE id=?').run('Newer server name', strength);
  markRevision(db, alice.id, 'exercise', strength);
  getExercise(db, alice.id, strength, fail);
  const plan = mutate('schedule', 'upsert', undefined, { routineId: routine, routineSnapshot: cached, scheduledDate: '2026-11-24' });
  assert.equal(plan.routineSnapshot.items[0].exercise.name, 'Exercise seen while offline');
  assert.equal(plan.routineSnapshot.items[0].exercise.revision, 2);
  assert.equal(plan.routineSnapshot.items[0].reps, 5);
  const badChild = structuredClone(cached);
  badChild.items[0].exercise.revision = 999;
  assert.throws(() => mutate('schedule', 'upsert', undefined, { routineId: routine, routineSnapshot: badChild, scheduledDate: '2026-11-24' }), { status: 409 });
  assert.equal(listSchedules(db, alice.id).length, 1);
});

test('pending exercise snapshots reject competing revisions and select trusted rebased content', t => {
  const { db, strength, other, mutate, session } = fixture(t);
  const cached = getExercise(db, alice.id, strength, fail);
  const pending = { ...cached, revision: 2, _pending: true, name: 'Offline deadlift cues' };
  mutate('exercise', 'upsert', strength, { ...cached, name: 'Another device deadlift' });
  const log = exerciseSnapshot => session([{ exerciseId: strength, exerciseSnapshot, sets: [{ reps: 5 }] }]);
  // Keeping the competing server definition must not change the queued log's movement.
  assert.throws(() => mutate('session', 'upsert', undefined, log(pending)), { status: 409 });
  assert.equal(listSessions(db, alice.id).length, 0);
  // Keeping the local definition rebases it to r3, while the queued snapshot still says r2.
  const rebased = mutate('exercise', 'upsert', strength, pending);
  assert.equal(rebased.revision, 3);
  const saved = mutate('session', 'upsert', undefined, log({ ...pending, arbitrary: 'untrusted attribute' }));
  assert.equal(saved.items[0].exerciseSnapshot.revision, 3);
  assert.equal(saved.items[0].exerciseName, pending.name);
  assert.equal(saved.items[0].exerciseSnapshot.arbitrary, undefined);
  assert.equal(saved.items[0].exerciseSnapshot._pending, undefined);
  // A matching foreign history or same-owner different ID is never a fallback.
  const foreign = getExercise(db, bob.id, other, fail);
  assert.throws(() => mutate('session', 'upsert', undefined, session([
    { exerciseId: other, exerciseSnapshot: { ...foreign, _pending: true }, sets: [{ reps: 5 }] },
  ])), { status: 409 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, exerciseSnapshot: { ...foreign, id: strength, _pending: true }, sets: [{ reps: 5 }] },
  ])), { status: 409 });
});

test('pending exercise content matching checks every meaningful field', t => {
  const { db, strength, mutate, session } = fixture(t);
  const trusted = getExercise(db, alice.id, strength, fail);
  for (const change of [
    { name: 'Different' }, { instructions: 'Different cues' }, { tags: ['different'] }, { equipment: ['barbell'] },
    { imageUrl: 'https://example.test/image.png' }, { sourceUrl: 'https://example.test/source' },
    { demoUrl: 'https://example.test/demo' }, { activityType: 'run' }, { tags: [{}] },
  ]) {
    assert.throws(() => mutate('session', 'upsert', undefined, session([
      { exerciseId: strength, exerciseSnapshot: { ...trusted, ...change, _pending: true }, sets: [{ reps: 5 }] },
    ])), { status: 409 }, JSON.stringify(change));
  }
  assert.throws(() => mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, exerciseSnapshot: { name: trusted.name, _pending: true }, sets: [{ reps: 5 }] },
  ])), { status: 409 });
  const saved = mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, exerciseSnapshot: { ...trusted, _pending: true, updatedAt: 'optimistic timestamp' }, sets: [{ reps: 5 }] },
  ]));
  assert.deepEqual(saved.items[0].exerciseSnapshot, trusted);
});

test('pending routine snapshots reject competing blueprints and match rebased prescriptions without item IDs', t => {
  const { db, routine, run, mutate } = fixture(t);
  db.prepare('INSERT INTO routine_items(id,routine_id,exercise_id,position,sets,reps) VALUES(?,?,?,?,?,?)')
    .run(randomUUID(), routine, run, 1, 1, null);
  const cached = getRoutine(db, alice.id, routine, fail);
  const pending = { ...cached, revision: 2, _pending: true,
    items: cached.items.map(item => ({ ...item, id: randomUUID(), sets: 4, reps: 8, notes: 'Offline prescription' })) };
  mutate('routine', 'upsert', routine, { ...cached, items: cached.items.map(item => ({ ...item, sets: 5 })) });
  const plan = routineSnapshot => ({ routineId: routine, routineSnapshot, scheduledDate: '2026-11-24' });
  assert.throws(() => mutate('schedule', 'upsert', undefined, plan(pending)), { status: 409 });
  assert.equal(listSchedules(db, alice.id).length, 0);
  const rebased = mutate('routine', 'upsert', routine, pending);
  assert.equal(rebased.revision, 3);
  assert.notEqual(rebased.items[0].id, pending.items[0].id);
  const saved = mutate('schedule', 'upsert', undefined, plan(pending));
  assert.equal(saved.routineSnapshot.revision, 3);
  assert.equal(saved.routineSnapshot.items[0].sets, 4);
  assert.equal(saved.routineSnapshot.items[0].reps, 8);
  assert.equal(saved.routineSnapshot.items[0].notes, 'Offline prescription');
  assert.equal(saved.routineSnapshot.items[0].id, rebased.items[0].id);
  // All other blueprint fields, ordered movements, and prescription metrics matter too.
  for (const change of [
    { name: 'Different' }, { description: 'Different' }, { tags: ['different'] }, { sourceUrl: 'https://example.test/routine' },
    ...['sets', 'reps', 'weightKg', 'durationSeconds', 'distanceMeters', 'steps', 'notes', 'exerciseId'].map(field => ({
      items: pending.items.map(item => ({ ...item, [field]: field === 'notes' ? 'Other' : field === 'exerciseId' ? randomUUID() : 50 })),
    })),
  ]) {
    assert.throws(() => mutate('schedule', 'upsert', undefined, plan({ ...pending, ...change })), { status: 409 }, JSON.stringify(change));
  }
  assert.throws(() => mutate('schedule', 'upsert', undefined, plan(pending), bob), { status: 409 });
  assert.throws(() => mutate('schedule', 'upsert', undefined, plan({ ...pending, items: [...pending.items].reverse() })), { status: 409 });
});

test('pending children of unchanged routines must match owned exercise history after conflict resolution', t => {
  const { db, routine, strength, mutate } = fixture(t);
  const cached = getRoutine(db, alice.id, routine, fail);
  const pendingChild = { ...cached.items[0].exercise, revision: 2, _pending: true, instructions: 'Offline cues' };
  cached.items[0].exercise = pendingChild;
  mutate('exercise', 'upsert', strength, { ...pendingChild, instructions: 'Competing cues' });
  getRoutine(db, alice.id, routine, fail);
  const plan = { routineId: routine, routineSnapshot: cached, scheduledDate: '2026-11-24' };
  assert.throws(() => mutate('schedule', 'upsert', undefined, plan), { status: 409 });
  mutate('exercise', 'upsert', strength, pendingChild);
  const saved = mutate('schedule', 'upsert', undefined, plan);
  assert.equal(saved.routineSnapshot.revision, 1);
  assert.equal(saved.routineSnapshot.items[0].exercise.revision, 3);
  assert.equal(saved.routineSnapshot.items[0].exercise.instructions, 'Offline cues');
});

test('actual performance is required and nullable/incomplete measurements never inherit targets', t => {
  const { strength, run, routine, mutate, session, db } = fixture(t);
  const plan = mutate('schedule', 'upsert', undefined, { routineId: routine, scheduledDate: '2026-11-23' });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [{}] }], { scheduleId: plan.id })), { status: 400 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [{ reps: 100, completed: false }] }])), { status: 400 });
  const log = mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, sets: [{ reps: 5, weightKg: 0 }, { reps: 100, weightKg: 150, completed: false }] },
    { exerciseId: run, sets: [{ distanceMeters: 5000, durationSeconds: 1800, steps: 6000 }] },
  ], { scheduleId: plan.id }));
  assert.equal(log.items[0].sets[0].durationSeconds, null);
  assert.equal(log.items[1].sets[0].reps, null);
  assert.equal(log.items[1].sets[0].weightKg, null);
  const records = computeRecords(listSessions(db, alice.id));
  assert.equal(records.find(record => record.exerciseId === strength).maxReps.value, 5);
  assert.equal(records.find(record => record.exerciseId === strength).maxWeight.value, 0);
  assert.deepEqual(computeSummary([log]), {
    sessionCount: 1, totalSteps: 6000, totalDistanceMeters: 5000, totalDurationSeconds: 1800,
    daily: [{ date: '2026-11-23', sessionCount: 1, steps: 6000, distanceMeters: 5000, durationSeconds: 1800 }],
  });
});

test('invalid numbers, duplicate IDs, timestamps, and oversized sessions roll back without records', t => {
  const { db, strength, mutate, session } = fixture(t);
  for (const set of [{ reps: 0 }, { reps: 1.5 }, { reps: '5' }, { reps: Infinity }, { weightKg: -1 }, { weightKg: 2001 },
    { durationSeconds: 0 }, { durationSeconds: 604801 }, { distanceMeters: 1.5 }, { distanceMeters: 10000001 },
    { steps: -1 }, { steps: '100' }, { reps: 2, completed: 'true' }]) {
    assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [set] }])), { status: 400 });
  }
  for (const performedAt of ['2026-11-23T19:00:00', '2026-02-30T19:00:00Z', '2026-11-23T24:00:00Z', 'tomorrow']) {
    assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [{ reps: 5 }] }], { performedAt })), { status: 400 });
  }
  const id = randomUUID();
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: [{ id, reps: 5 }, { id, reps: 6 }] }])), { status: 400 });
  assert.throws(() => mutate('session', 'upsert', undefined, session([{ exerciseId: strength, sets: Array.from({ length: 101 }, () => ({ reps: 5 })) }])), { status: 400 });
  assert.throws(() => mutate('session', 'upsert', undefined, session(Array.from({ length: 11 }, () => ({ exerciseId: strength, sets: Array.from({ length: 100 }, () => ({ reps: 5 })) })))), { status: 400 });
  assert.equal(db.prepare('SELECT count(*) AS count FROM workout_sessions').get().count, 0);
});

test('records compare equal distances, resolve ties deterministically, and recalculate after corrections/deletions', t => {
  const { db, strength, run, mutate, session } = fixture(t);
  const first = mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, sets: [{ reps: 5, weightKg: 100 }, { reps: 8, weightKg: 80 }, { reps: 1, weightKg: 200, completed: false }] },
    { exerciseId: run, sets: [{ distanceMeters: 1000, durationSeconds: 300, steps: 1200 }] },
  ], { performedAt: '2026-11-24T01:00:00Z', localDate: '2026-11-23' }));
  const second = mutate('session', 'upsert', undefined, session([
    { exerciseId: strength, sets: [{ reps: 12, weightKg: 90 }] },
    { exerciseId: run, sets: [{ distanceMeters: 1000, durationSeconds: 280, steps: 1100 }, { distanceMeters: 5000, durationSeconds: 1900, steps: 6000 }] },
  ], { performedAt: '2026-11-24T12:00:00Z', localDate: '2026-11-24' }));
  const third = mutate('session', 'upsert', undefined, session([
    { exerciseId: run, sets: [{ distanceMeters: 1000, durationSeconds: 280, steps: 1300 }] },
  ], { performedAt: '2026-11-25T00:00:00Z', localDate: '2026-11-24' }));
  let records = computeRecords(listSessions(db, alice.id));
  assert.equal(records.find(record => record.exerciseId === strength).maxWeight.value, 100);
  assert.equal(records.find(record => record.exerciseId === strength).maxReps.value, 12);
  const runRecord = records.find(record => record.exerciseId === run);
  assert.equal(runRecord.maxDuration.value, 1900, 'duration record is explicitly longest');
  assert.equal(runRecord.maxSteps.value, 6000);
  assert.deepEqual(runRecord.fastestTimes.map(record => [record.distanceMeters, record.durationSeconds, record.sessionId]), [[1000, 280, second.id], [5000, 1900, second.id]]);
  assert.equal(runRecord.fastestTimes[1].paceSecondsPerKm, 380);
  const summary = computeSummary(listSessions(db, alice.id));
  assert.deepEqual([summary.sessionCount, summary.totalDistanceMeters, summary.totalDurationSeconds, summary.totalSteps], [3, 8000, 2760, 9600]);
  assert.deepEqual(computeSummary(listSessions(db, alice.id), { from: '2026-11-23', to: '2026-11-23' }).daily,
    [{ date: '2026-11-23', sessionCount: 1, steps: 1200, distanceMeters: 1000, durationSeconds: 300 }]);
  const edited = structuredClone(second);
  edited.items[0].sets[0].weightKg = 110;
  mutate('session', 'upsert', second.id, edited);
  assert.equal(computeRecords(listSessions(db, alice.id)).find(record => record.exerciseId === strength).maxWeight.value, 110);
  mutate('session', 'delete', second.id);
  records = computeRecords(listSessions(db, alice.id));
  assert.equal(records.find(record => record.exerciseId === strength).maxWeight.value, 100);
  assert.equal(records.find(record => record.exerciseId === strength).maxReps.value, 8);
  assert.deepEqual(records.find(record => record.exerciseId === run).fastestTimes.map(record => record.sessionId), [third.id]);
  mutate('session', 'delete', first.id);
  assert.equal(computeRecords(listSessions(db, alice.id)).some(record => record.exerciseId === strength), false);
  assert.deepEqual(versionState(db, alice.id, 'session', second.id), { revision: 3, deleted: true });
});

test('pure metrics preserve inputs, ignore incomplete sets, and use stable ties independent of input order', () => {
  const entries = ['b', 'a'].map(id => ({ id, performedAt: '2026-11-23T10:00:00Z', localDate: '2026-11-23',
    items: [{ exerciseId: 'exercise', exerciseName: 'Run', sets: [{ distanceMeters: 1000, durationSeconds: 300, completed: true }, { distanceMeters: 10000, durationSeconds: 30, steps: 10000, completed: false }] }] }));
  const before = JSON.stringify(entries);
  assert.equal(computeRecords(entries)[0].fastestTimes[0].sessionId, 'a');
  assert.equal(computeRecords(entries)[0].maxDistance.value, 1000);
  assert.equal(computeSummary(entries).totalDistanceMeters, 2000);
  assert.equal(JSON.stringify(entries), before);
});

test('HTTP handler validates range filters and supports authenticated collection/detail/CRUD response shapes', async t => {
  const { db, run } = fixture(t);
  async function request(path, method = 'GET', value, user = alice) {
    let response;
    const handled = await handleTraining({ req: { method }, url: new URL(path, 'http://localhost'), db, user,
      body: async () => value, send: (status, body) => { response = { status, body }; }, fail });
    return { handled, ...response };
  }
  const created = await request('/api/schedules', 'POST', { title: 'Walk tomorrow', scheduledDate: '2026-11-24' });
  assert.equal(created.status, 201);
  assert.equal(created.body.schedule.title, 'Walk tomorrow');
  assert.equal((await request('/api/schedules?from=2026-11-25')).body.schedules.length, 0);
  assert.equal((await request(`/api/schedules/${created.body.schedule.id}`)).body.schedule.revision, 1);
  await assert.rejects(request('/api/schedules?from=2026-11-25&to=2026-11-24'), { status: 400 });
  await assert.rejects(request('/api/sessions?from=2026-02-30'), { status: 400 });
  const session = await request('/api/sessions', 'POST', { title: 'Morning run', performedAt: '2026-11-24T01:00:00Z', localDate: '2026-11-23',
    items: [{ exerciseId: run, sets: [{ distanceMeters: 1000, durationSeconds: 300, steps: 1200 }] }] });
  assert.equal(session.status, 201);
  assert.equal((await request('/api/records?from=2026-11-24')).body.records.length, 1, 'records remain all-time');
  assert.equal((await request('/api/records?from=2026-11-24')).body.summary.sessionCount, 0);
  assert.equal((await request('/api/records', 'GET', undefined, bob)).body.records.length, 0);
  assert.equal((await request(`/api/sessions/${session.body.session.id}`, 'DELETE')).body.ok, true);
  await assert.rejects(request(`/api/sessions/${session.body.session.id}`, 'PUT', {}), { status: 404 });
});

test('real app keeps auth sessions separate from completed workout sessions across restart', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'adwa-training-'));
  let app;
  let base;
  t.after(async () => { await app?.close(); await rm(dataDir, { recursive: true, force: true }); });
  async function start() {
    app = createApp({ dataDir, seedCatalog: false, aiConfig: { mode: 'disabled' } });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  await start();
  let cookie = '';
  async function request(path, method = 'GET', value) {
    const response = await fetch(`${base}${path}`, { method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(value !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(value !== undefined ? { body: JSON.stringify(value) } : {}),
    });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, body: await response.json() };
  }
  const registered = await request('/api/auth/register', 'POST', { email: 'training@example.test', displayName: 'Training Tester', password: 'a-long-training-password' });
  assert.equal(registered.status, 201);
  const exercise = await request('/api/exercises', 'POST', { name: 'Run', activityType: 'run' });
  assert.equal(exercise.status, 201);
  const logged = await request('/api/sessions', 'POST', {
    title: 'Morning run', performedAt: '2026-11-24T01:00:00Z', localDate: '2026-11-23',
    items: [{ exerciseId: exercise.body.exercise.id, sets: [{ distanceMeters: 5000, durationSeconds: 1800, steps: 6000 }] }],
  });
  assert.equal(logged.status, 201);
  assert.equal((await request('/api/me')).status, 200);
  const db = new DatabaseSync(join(dataDir, 'adwa.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS count FROM sessions').get().count, 1, 'authentication has its original table');
  assert.equal(db.prepare('SELECT count(*) AS count FROM workout_sessions').get().count, 1, 'completed logs have a separate table');
  db.close();
  await app.close();
  await start();
  assert.equal((await request('/api/me')).status, 200, 'auth cookie survives the restart');
  assert.equal((await request('/api/sessions')).body.sessions[0].items[0].sets[0].steps, 6000);
  assert.equal((await request('/api/records')).body.records[0].fastestTimes[0].durationSeconds, 1800);
  assert.equal((await request(`/api/sessions/${logged.body.session.id}`, 'DELETE')).status, 200);
  assert.equal((await request('/api/me')).status, 200, 'deleting a completed workout cannot delete the auth session');
  assert.equal((await request('/api/records')).body.records.length, 0);
});
