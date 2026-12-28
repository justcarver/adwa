import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_INTERVAL, intervalConfig, intervalTotal, startInterval, advanceInterval, pauseInterval, resumeInterval, restoreInterval } from '../web/interval-model.js';
import { INTERVAL_TONES } from '../web/interval-audio.js';

test('interval configuration validates bounds and planned total excludes final rest', () => {
  assert.equal(intervalTotal({ workSeconds: 30, restSeconds: 10, rounds: 3 }), 110000);
  assert.equal(intervalConfig({ ...DEFAULT_INTERVAL, label: ' Plank ' }).label, 'Plank');
  for (const change of [{ workSeconds: 0 }, { restSeconds: -1 }, { rounds: 0 }, { rounds: 101 }, { workSeconds: 1.5 }, { workSeconds: Infinity }, { restSeconds: 86401 }, { label: '' }]) assert.throws(() => intervalConfig({ label: 'Old timer', workSeconds: 30, restSeconds: 15, rounds: 8, ...change }));
});
test('work/rest cycles signal boundaries once and complete after the final work period', () => {
  let state = startInterval({ label: 'Plank', workSeconds: 3, restSeconds: 2, rounds: 2 }, 1000);
  const original = structuredClone(state);
  let next = advanceInterval(state, 4000);
  assert.deepEqual(state, original, 'pure transition preserves input');
  assert.equal(next.signal, 'rest'); assert.equal(next.state.remainingMs, 2000);
  assert.equal(advanceInterval(next.state, 4000).signal, null, 'same boundary does not repeat');
  next = advanceInterval(next.state, 6000);
  assert.equal(next.signal, 'work'); assert.equal(next.state.round, 2);
  next = advanceInterval(next.state, 9000);
  assert.equal(next.signal, 'complete'); assert.equal(next.state.status, 'complete');
  assert.equal(next.state.remainingMs, 0); assert.equal(next.state.deadlineMs, null);
  assert.equal(advanceInterval(next.state, 9999999).signal, null);
});
test('zero-rest rounds and one-round sessions have no trailing rest', () => {
  const state = startInterval({ label: 'Work', workSeconds: 1, restSeconds: 0, rounds: 3 }, 0);
  const next = advanceInterval(state, 1000);
  assert.equal(next.signal, 'work'); assert.equal(next.state.round, 2);
  assert.equal(advanceInterval(next.state, 3000).signal, 'complete');
  assert.equal(advanceInterval(startInterval({ label: 'Once', workSeconds: 1, restSeconds: 99, rounds: 1 }, 0), 1000).state.status, 'complete');
});
test('late callbacks catch up without drift or bursts of obsolete sound cues', () => {
  const state = startInterval({ label: 'Intervals', workSeconds: 10, restSeconds: 5, rounds: 4 }, 0);
  const next = advanceInterval(state, 37000);
  assert.equal(next.state.phase, 'work'); assert.equal(next.state.round, 3);
  assert.equal(next.state.remainingMs, 3000); assert.equal(next.state.deadlineMs, 40000);
  assert.equal(next.signal, null);
  assert.equal(advanceInterval(state, 1000000).signal, 'complete');
});
test('pause/resume preserves fractional remaining time and restored timers require resume', () => {
  const paused = pauseInterval(startInterval({ label: 'Hold', workSeconds: 10, restSeconds: 3, rounds: 2 }, 0), 1250);
  assert.equal(paused.remainingMs, 8750);
  assert.equal(advanceInterval(paused, 500000).state.remainingMs, 8750);
  const resumed = resumeInterval(paused, 200000);
  assert.equal(resumed.deadlineMs, 208750);
  assert.equal(advanceInterval(resumed, 208750).signal, 'rest');
  assert.equal(restoreInterval(resumed, 201000).status, 'paused');
  assert.equal(restoreInterval(resumed, 201000).remainingMs, 7750);
  assert.throws(() => restoreInterval({ ...resumed, deadlineMs: null }, 0));
  assert.throws(() => restoreInterval({ ...resumed, round: 101 }, 0));
});
test('round start, next exercise, rest and completion tones have distinct offline patterns', () => {
  const patterns = Object.values(INTERVAL_TONES).map(value => JSON.stringify(value));
  assert.equal(new Set(patterns).size, 4);
  assert.ok(Object.values(INTERVAL_TONES).flat().every(([hz, offset, duration]) => hz > 0 && offset >= 0 && duration > 0));
});

const circuit = { label: 'Circuit', exercises: [{ label: 'A', workSeconds: 2 }, { label: 'B', workSeconds: 3 }, { label: 'C', workSeconds: 4 }], restSeconds: 5, rounds: 2 };

test('exercise lists validate each name and duration and support ten or more exercises', () => {
  assert.equal(intervalTotal(circuit), 23000);
  assert.equal(intervalConfig({ ...circuit, exercises: [{ label: ' Sprint ', workSeconds: 60 }] }).exercises[0].label, 'Sprint');
  for (const exercises of [null, {}, [], Array(101).fill(circuit.exercises[0]), [null], [{ label: '', workSeconds: 1 }], [{ label: 'A'.repeat(121), workSeconds: 1 }], [{ label: 'A', workSeconds: 0 }], [{ label: 'A', workSeconds: 1.5 }], [{ label: 'A', workSeconds: 86401 }]]) assert.throws(() => intervalConfig({ ...circuit, exercises }));
  const exercises = Array.from({ length: 10 }, (_, index) => ({ label: `Exercise ${index + 1}`, workSeconds: index + 1 }));
  let state = startInterval({ ...circuit, exercises, rounds: 1 }, 0);
  for (let index = 0, now = 0; index < exercises.length; index++) {
    now += exercises[index].workSeconds * 1000;
    const next = advanceInterval(state, now);
    assert.equal(next.signal, index === 9 ? 'complete' : 'next');
    assert.equal(next.state.exerciseIndex, Math.min(index + 1, 9));
    state = next.state;
  }
  assert.equal(state.status, 'complete');
});

test('each round runs all exercises for their own durations, then rests except at the end', () => {
  let state = startInterval(circuit, 0);
  for (const [now, phase, index, round, remainingMs, signal] of [
    [2000, 'work', 1, 1, 3000, 'next'], [5000, 'work', 2, 1, 4000, 'next'],
    [9000, 'rest', 2, 1, 5000, 'rest'], [14000, 'work', 0, 2, 2000, 'work'],
    [16000, 'work', 1, 2, 3000, 'next'], [19000, 'work', 2, 2, 4000, 'next'],
    [23000, 'complete', 2, 2, 0, 'complete'],
  ]) {
    const next = advanceInterval(state, now);
    assert.deepEqual([next.state.phase, next.state.exerciseIndex, next.state.round, next.state.remainingMs, next.signal], [phase, index, round, remainingMs, signal]);
    assert.equal(advanceInterval(next.state, now).signal, null);
    state = next.state;
  }
});

test('zero rest restarts the sequence, and one round still runs every exercise', () => {
  const noRest = startInterval({ ...circuit, restSeconds: 0 }, 0);
  const next = advanceInterval(noRest, 9000);
  assert.deepEqual([next.state.phase, next.state.exerciseIndex, next.state.round, next.signal], ['work', 0, 2, 'work']);
  assert.equal(advanceInterval(noRest, 18000).signal, 'complete');
  const once = startInterval({ ...circuit, rounds: 1 }, 0);
  assert.equal(advanceInterval(once, 5000).state.phase, 'work');
  assert.equal(advanceInterval(once, 9000).signal, 'complete');
});

test('catch-up, pause and restore retain the current exercise and fractional remaining time', () => {
  const start = startInterval(circuit, 0);
  const late = advanceInterval(start, 17500);
  assert.deepEqual([late.state.exerciseIndex, late.state.round, late.state.remainingMs, late.signal], [1, 2, 1500, 'next']);
  assert.equal(advanceInterval(start, 18000).signal, null, 'do not play an obsolete next-exercise cue');
  const paused = pauseInterval(start, 2750);
  assert.deepEqual([paused.exerciseIndex, paused.remainingMs], [1, 2250]);
  const resumed = resumeInterval(restoreInterval(paused, 999999), 10000);
  assert.equal(advanceInterval(resumed, 12250).state.exerciseIndex, 2);
  const restoredRest = restoreInterval(advanceInterval(start, 10000).state, 11000);
  assert.deepEqual([restoredRest.status, restoredRest.phase, restoredRest.exerciseIndex, restoredRest.remainingMs], ['paused', 'rest', 2, 3000]);
  for (const change of [{ exerciseIndex: -1 }, { exerciseIndex: 3 }, { exerciseIndex: undefined }, { phase: 'rest', exerciseIndex: 0 }, { remainingMs: 3001 }]) assert.throws(() => restoreInterval({ ...paused, ...change }, 0));
});

test('saved single-work timers migrate without losing their current work/rest progress', () => {
  const config = { label: 'Sprint', workSeconds: 10, restSeconds: 5, rounds: 2 };
  assert.deepEqual(intervalConfig(config).exercises, [{ label: 'Sprint', workSeconds: 10 }]);
  const saved = { config, status: 'paused', phase: 'work', round: 2, remainingMs: 2500, deadlineMs: null };
  const restored = restoreInterval(saved, 50000);
  assert.equal(restored.exerciseIndex, 0);
  assert.equal(restored.remainingMs, 2500);
  assert.equal(advanceInterval(resumeInterval(restored, 50000), 52500).signal, 'complete');
  const rest = restoreInterval({ ...saved, phase: 'rest', round: 1 }, 50000);
  assert.equal(advanceInterval(resumeInterval(rest, 50000), 52500).signal, 'work');
});
