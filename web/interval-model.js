export const DEFAULT_INTERVAL = Object.freeze({ label: 'Workout intervals', exercises: Object.freeze([Object.freeze({ label: 'Exercise 1', workSeconds: 30 })]), restSeconds: 15, rounds: 8 });

export function intervalConfig(value) {
  const label = typeof value?.label === 'string' ? value.label.trim() : '';
  if (!label || label.length > 120) throw new Error('Give the timer a name of 1–120 characters.');
  for (const [key, min, max] of [['restSeconds', 0, 86400], ['rounds', 1, 100]]) {
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) throw new Error(`${key === 'rounds' ? 'Rounds' : 'Rest time'} must be a whole number from ${min} to ${max}${key === 'rounds' ? '' : ' seconds'}.`);
  }
  // Older saved timers contain one work duration instead of an exercise list.
  const rows = value.exercises === undefined ? [{ label, workSeconds: value.workSeconds }] : value.exercises;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) throw new Error('Add between 1 and 100 exercises.');
  const exercises = rows.map((row, index) => {
    const name = typeof row?.label === 'string' ? row.label.trim() : '';
    if (!name || name.length > 120) throw new Error(`Give exercise ${index + 1} a name of 1–120 characters.`);
    if (!Number.isInteger(row.workSeconds) || row.workSeconds < 1 || row.workSeconds > 86400) throw new Error(`Exercise ${index + 1} work time must be a whole number from 1 to 86400 seconds.`);
    return { label: name, workSeconds: row.workSeconds };
  });
  return { label, exercises, restSeconds: value.restSeconds, rounds: value.rounds };
}

export const intervalTotal = config => ((config.exercises ? config.exercises.reduce((total, exercise) => total + exercise.workSeconds, 0) : config.workSeconds) * config.rounds + config.restSeconds * (config.rounds - 1)) * 1000;
export function startInterval(config, now) {
  config = intervalConfig(config);
  const remainingMs = config.exercises[0].workSeconds * 1000;
  return { config, status: 'running', phase: 'work', round: 1, exerciseIndex: 0, remainingMs, deadlineMs: now + remainingMs };
}

export function advanceInterval(value, now) {
  const state = structuredClone(value);
  if (state.status !== 'running') return { state, signal: null };
  let signal = null, boundary = null;
  while (now >= state.deadlineMs && state.status === 'running') {
    boundary = state.deadlineMs;
    if (state.phase === 'work' && state.exerciseIndex < state.config.exercises.length - 1) {
      state.exerciseIndex++; state.deadlineMs += state.config.exercises[state.exerciseIndex].workSeconds * 1000; signal = 'next';
    } else if (state.phase === 'work' && state.round === state.config.rounds) {
      state.status = 'complete'; state.phase = 'complete'; state.remainingMs = 0; state.deadlineMs = null; signal = 'complete';
    } else if (state.phase === 'work' && state.config.restSeconds > 0) {
      state.phase = 'rest'; state.deadlineMs += state.config.restSeconds * 1000; signal = 'rest';
    } else {
      state.phase = 'work'; state.round++; state.exerciseIndex = 0; state.deadlineMs += state.config.exercises[0].workSeconds * 1000; signal = 'work';
    }
  }
  if (state.status === 'running') state.remainingMs = Math.max(0, state.deadlineMs - now);
  // Reconstruct time after a throttled callback without replaying old beeps.
  if (signal !== 'complete' && boundary !== null && now - boundary > 1500) signal = null;
  return { state, signal };
}

export function pauseInterval(value, now) {
  const { state } = advanceInterval(value, now);
  if (state.status === 'running') { state.status = 'paused'; state.deadlineMs = null; }
  return state;
}
export function resumeInterval(value, now) {
  const state = structuredClone(value);
  if (state.status === 'paused') { state.status = 'running'; state.deadlineMs = now + state.remainingMs; }
  return state;
}
export function restoreInterval(value, now) {
  const config = intervalConfig(value?.config);
  const exerciseIndex = value.exerciseIndex === undefined && value.config.exercises === undefined ? 0 : value.exerciseIndex;
  if (!['running', 'paused', 'complete'].includes(value.status) || !Number.isInteger(value.round) || value.round < 1 || value.round > config.rounds) throw new Error('Invalid saved timer.');
  if (!Number.isInteger(exerciseIndex) || exerciseIndex < 0 || exerciseIndex >= config.exercises.length) throw new Error('Invalid saved timer.');
  if (!['work', 'rest', 'complete'].includes(value.phase) || !Number.isFinite(value.remainingMs) || value.remainingMs < 0 || value.remainingMs > 86400000) throw new Error('Invalid saved timer.');
  if (value.status === 'running' && !Number.isFinite(value.deadlineMs)) throw new Error('Invalid saved timer.');
  if (value.status !== 'complete' && (value.phase === 'complete' || value.remainingMs === 0)) throw new Error('Invalid saved timer.');
  if (value.phase === 'rest' && (exerciseIndex !== config.exercises.length - 1 || value.round === config.rounds || config.restSeconds === 0)) throw new Error('Invalid saved timer.');
  if (value.status === 'complete' && (value.phase !== 'complete' || value.round !== config.rounds || exerciseIndex !== config.exercises.length - 1 || value.remainingMs !== 0)) throw new Error('Invalid saved timer.');
  const duration = value.phase === 'rest' ? config.restSeconds : config.exercises[exerciseIndex].workSeconds;
  if (value.remainingMs > duration * 1000) throw new Error('Invalid saved timer.');
  const state = { ...value, config, exerciseIndex };
  return pauseInterval(state, now);
}
