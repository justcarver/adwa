import { DEFAULT_INTERVAL, intervalConfig, intervalTotal, startInterval, advanceInterval, pauseInterval, resumeInterval, restoreInterval } from './interval-model.js';
import { createIntervalAudio } from './interval-audio.js';

const format = ms => {
  const seconds = Math.ceil(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export function createIntervalTimer({ esc, getRoutines, toast }) {
  const audio = createIntervalAudio();
  let owner = null, state = null, target = null, wake = null, wakeRequest = null;
  let config = intervalConfig(DEFAULT_INTERVAL), draft = null, sound = true, volume = .5, notice = '', savedSecond = null, starting = false, generation = 0;
  const key = () => `adwa-interval-v1:${owner}`;
  const active = () => ['running', 'paused'].includes(state?.status);
  const soundOptions = () => audio.configure({ enabled: sound, volume });

  function save() {
    if (!owner) return;
    try { localStorage.setItem(key(), JSON.stringify({ version: 1, config, state, sound, volume })); }
    catch { notice = 'Browser storage is unavailable. This timer cannot be restored after reopening.'; }
  }
  function releaseWake() { const old = wake; wake = null; old?.release().catch(() => {}); }
  async function acquireWake() {
    if (wake || wakeRequest || state?.status !== 'running' || document.hidden || !navigator.wakeLock?.request) return;
    const requestedOwner = owner;
    wakeRequest = navigator.wakeLock.request('screen').then(lock => {
      if (owner !== requestedOwner || state?.status !== 'running' || document.hidden) { lock.release().catch(() => {}); return; }
      wake = lock; lock.addEventListener('release', () => { if (wake === lock) wake = null; paint(); });
    }).catch(() => {}).finally(() => { wakeRequest = null; paint(); });
    await wakeRequest;
  }
  function setOwner(id) {
    if (id === owner) return;
    generation++; starting = false;
    if (state?.status === 'running') { state = pauseInterval(state, Date.now()); save(); }
    audio.dispose(); releaseWake(); owner = id; state = null; target = null; draft = null;
    config = intervalConfig(DEFAULT_INTERVAL); sound = true; volume = .5; notice = ''; savedSecond = null;
    if (!id) return;
    try {
      const saved = JSON.parse(localStorage.getItem(key()) || 'null');
      if (saved?.version === 1) {
        config = intervalConfig(saved.config); sound = saved.sound !== false;
        volume = Number.isFinite(saved.volume) ? Math.max(0, Math.min(1, saved.volume)) : .5;
        if (saved.state) { state = restoreInterval(saved.state, Date.now()); notice = active() ? 'Timer restored paused. Tap Resume to enable sound and continue.' : 'Your last interval session is complete.'; save(); }
      }
    } catch { notice = 'Saved timer settings could not be restored. Set up a new timer.'; }
    soundOptions();
  }
  function forget() {
    generation++; starting = false;
    if (owner) { try { localStorage.removeItem(key()); } catch {} }
    state = null; audio.dispose(); releaseWake();
  }
  function values() {
    if (draft) return draft;
    return { label: config.label, exercises: config.exercises.map(exercise => ({ label: exercise.label, workMinutes: Math.floor(exercise.workSeconds / 60), workSeconds: exercise.workSeconds % 60 })),
      restMinutes: Math.floor(config.restSeconds / 60), restSeconds: config.restSeconds % 60, rounds: config.rounds };
  }
  const exerciseField = (name, index) => `${name}${index || ''}`;
  function capture() {
    const form = target?.querySelector('#interval-form');
    if (!form || active() || form.querySelector('#interval-settings').disabled) return;
    const fields = Object.fromEntries(new FormData(form));
    draft = { label: fields.label, restMinutes: fields.restMinutes, restSeconds: fields.restSeconds, rounds: fields.rounds,
      exercises: Array.from(form.querySelectorAll('.interval-exercise'), (_, index) => ({ label: fields[exerciseField('exerciseLabel', index)], workMinutes: fields[exerciseField('workMinutes', index)], workSeconds: fields[exerciseField('workSeconds', index)] })) };
    try {
      const next = parseValues(draft);
      if (state?.status === 'complete' && JSON.stringify(next) !== JSON.stringify(config)) { state = null; notice = ''; }
      config = next; save();
    } catch { /* Keep the last valid preview while a field is being edited. */ }
    paint();
  }
  function parseDraft() {
    capture(); return parseValues(values());
  }
  function parseValues(value) {
    for (const field of [value.restMinutes, value.restSeconds, value.rounds, ...value.exercises.flatMap(exercise => [exercise.workMinutes, exercise.workSeconds])]) {
      if (field === '' || !Number.isInteger(Number(field)) || Number(field) < 0) throw new Error('Enter whole minutes, seconds, and rounds.');
    }
    if (value.exercises.some(exercise => Number(exercise.workSeconds) > 59) || Number(value.restSeconds) > 59) throw new Error('Use 0–59 in the seconds fields.');
    return intervalConfig({ label: value.label, exercises: value.exercises.map(exercise => ({ label: exercise.label, workSeconds: Number(exercise.workMinutes) * 60 + Number(exercise.workSeconds) })),
      restSeconds: Number(value.restMinutes) * 60 + Number(value.restSeconds), rounds: Number(value.rounds) });
  }
  function presets() {
    return getRoutines().flatMap(routine => routine.items.map((item, index) => ({ routine, item, index }))).filter(({ item }) => item.durationSeconds > 0);
  }
  function render(element, captureCurrent = true) {
    if (captureCurrent) capture(); target = element;
    const v = values();
    const input = (label, name, max, value = v[name]) => `<label class="field"><span>${label}</span><input type="number" name="${name}" value="${esc(value)}" min="${name === 'rounds' ? 1 : 0}" max="${max}" step="1" inputmode="numeric" required></label>`;
    target.innerHTML = `<section class="training-intro"><div><p class="eyebrow">WORK. REST. REPEAT.</p><h1>Interval timer.</h1><p class="muted">Set a time for each exercise. Complete the sequence, rest, then repeat.</p></div></section>
      <div class="interval-layout"><section class="interval-clock" aria-label="Interval progress"><p id="interval-phase" class="eyebrow" role="status" aria-live="polite"></p><p id="interval-label" class="field-help"></p><h2 id="interval-exercise" aria-live="polite" aria-atomic="true"></h2><p id="interval-remaining" class="interval-digits" role="timer" aria-live="off"></p><p id="interval-round"></p><p id="interval-next" class="field-help"></p><progress id="interval-progress" max="1" value="0" aria-label="Current interval progress"></progress><div class="interval-controls"><button type="button" class="button primary" data-interval-action="toggle">Start</button><button type="button" class="button secondary" data-interval-action="reset">Reset</button></div><p id="interval-total" class="field-help"></p></section>
      <section class="interval-settings"><form id="interval-form"><fieldset id="interval-settings"><legend>Set up your intervals</legend>
      <label class="field"><span>Start from a timed routine movement (optional)</span><select id="interval-preset"><option value="">Custom timer</option>${presets().map(({ routine, item, index }) => `<option value="${esc(routine.id)}:${index}">${esc(item.exercise?.name || 'Movement')} · ${esc(routine.name)}</option>`).join('')}</select></label>
      <label class="field"><span>Workout name</span><input name="label" value="${esc(v.label)}" required maxlength="120"></label>
      <h3>Exercise sequence</h3><p class="field-help">Exercises run in this order with no rest between them.</p>
      <div class="interval-exercises">${v.exercises.map((exercise, index) => `<fieldset class="interval-exercise"><legend>Exercise ${index + 1}</legend>
      <label class="field"><span>Exercise name</span><input name="${exerciseField('exerciseLabel', index)}" value="${esc(exercise.label)}" required maxlength="120"></label>
      <div class="interval-time-fields">${input('Minutes', exerciseField('workMinutes', index), 1440, exercise.workMinutes)}${input('Seconds', exerciseField('workSeconds', index), 59, exercise.workSeconds)}</div>
      <div class="interval-exercise-actions"><button type="button" class="button secondary" data-interval-action="up" data-index="${index}" aria-label="Move exercise ${index + 1} up" ${index === 0 ? 'disabled' : ''}>Move up</button><button type="button" class="button secondary" data-interval-action="down" data-index="${index}" aria-label="Move exercise ${index + 1} down" ${index === v.exercises.length - 1 ? 'disabled' : ''}>Move down</button><button type="button" class="button secondary" data-interval-action="remove" data-index="${index}" aria-label="Remove exercise ${index + 1}" ${v.exercises.length === 1 ? 'disabled' : ''}>Remove</button></div></fieldset>`).join('')}</div>
      <button type="button" class="button secondary interval-add" data-interval-action="add" ${v.exercises.length >= 100 ? 'disabled' : ''}>Add exercise</button>
      <h3>Rest between rounds</h3><div class="interval-time-fields">${input('Minutes', 'restMinutes', 1440)}${input('Seconds', 'restSeconds', 59)}</div>${input('Rounds', 'rounds', 100)}
      <p class="field-help">Rest follows the full exercise sequence. The timer finishes after the last exercise of the last round, with no final rest. Zero rest starts the next round immediately.</p></fieldset></form>
      <div class="interval-sound"><label class="interval-check"><input id="interval-sound" type="checkbox" ${sound ? 'checked' : ''}> Sound cues</label><label class="field"><span>Sound volume</span><input id="interval-volume" type="range" min="0" max="1" step=".05" value="${volume}"></label><div class="interval-sound-tests">${[['next', 'Test next-exercise sound'], ['rest', 'Test rest sound'], ['work', 'Test round-start sound'], ['complete', 'Test completion sound']].map(([kind, label]) => `<button type="button" class="button secondary" data-interval-action="sound" data-sound="${kind}">${label}</button>`).join('')}</div></div>
      <p id="interval-notice" class="interval-notice" role="status"></p><p id="interval-wake" class="field-help"></p><p class="field-help">Keep ADWA open and your device volume on. Locked screens and suspended apps can delay or silence cues. Timing catches up when the app resumes. This timer stays on this device; record actual performance separately in History.</p></section></div>`;
    target.querySelector('#interval-form').addEventListener('submit', event => { event.preventDefault(); toggle(); });
    target.querySelector('#interval-form').addEventListener('input', capture);
    target.querySelector('#interval-preset').addEventListener('change', event => {
      const preset = presets().find(({ routine, index }) => `${routine.id}:${index}` === event.target.value);
      if (!preset) return;
      capture(); const previous = values();
      const label = preset.item.exercise?.name || preset.routine.name;
      draft = { ...previous, label, exercises: [{ label, workMinutes: Math.floor(preset.item.durationSeconds / 60), workSeconds: preset.item.durationSeconds % 60 }], rounds: preset.item.sets || 1 };
      state = null; notice = '';
      config = parseValues(draft); save(); render(target, false);
    });
    target.querySelector('#interval-sound').addEventListener('change', event => { sound = event.target.checked; soundOptions(); save(); paint(); });
    target.querySelector('#interval-volume').addEventListener('input', event => { volume = Number(event.target.value); soundOptions(); save(); });
    paint();
  }
  async function toggle() {
    if (!owner) return;
    if (starting) return;
    if (state?.status === 'running') { state = pauseInterval(state, Date.now()); audio.stop(); releaseWake(); save(); paint(); return; }
    const token = generation;
    starting = true;
    try {
      const next = state?.status === 'paused' ? state.config : parseDraft();
      const capturedOwner = owner;
      const ready = await audio.unlock();
      if (capturedOwner !== owner || token !== generation) return;
      config = next; draft = null;
      state = state?.status === 'paused' ? resumeInterval(state, Date.now()) : startInterval(config, Date.now());
      notice = ready || !sound ? '' : 'Sound is unavailable or blocked. The visual timer is still running; use a sound-test button to retry.';
      audio.play(state.phase); save(); acquireWake(); paint();
    } catch (error) { notice = error.message; paint(); }
    finally { if (token === generation) starting = false; }
  }
  function reset() {
    if (active() && !confirm('Reset this interval session? Workout logs are unaffected.')) return;
    generation++; starting = false; state = null; draft = null; audio.stop(); releaseWake(); notice = ''; save(); render(target, false);
  }
  function editExercises(action, index) {
    if (active() || starting) return;
    capture();
    const value = values();
    if (action === 'add' && value.exercises.length < 100) value.exercises.push({ label: `Exercise ${value.exercises.length + 1}`, workMinutes: 0, workSeconds: 30 });
    else if (action === 'remove' && value.exercises.length > 1 && index >= 0 && index < value.exercises.length) value.exercises.splice(index, 1);
    else if (action === 'up' || action === 'down') {
      const next = index + (action === 'up' ? -1 : 1);
      if (index < 0 || index >= value.exercises.length || next < 0 || next >= value.exercises.length) return;
      [value.exercises[index], value.exercises[next]] = [value.exercises[next], value.exercises[index]];
    } else return;
    state = null; notice = '';
    draft = value;
    try { config = parseValues(draft); save(); } catch { /* Preserve incomplete edits while adding or moving exercises. */ }
    render(target, false);
    const focusIndex = action === 'add' ? value.exercises.length - 1 : action === 'up' ? index - 1 : action === 'down' ? index + 1 : Math.min(index, value.exercises.length - 1);
    target.querySelector(`[name=${exerciseField('exerciseLabel', focusIndex)}]`).focus();
  }
  function paint() {
    const strip = document.querySelector('#timer-strip');
    if (strip) {
      strip.hidden = !active();
      if (active()) {
        if (!strip.querySelector('[data-timer-summary]')) strip.innerHTML = '<span data-timer-summary></span><button type="button" class="text-button" data-action="view" data-view="timer">Open timer</button>';
        strip.querySelector('[data-timer-summary]').textContent = `${state.config.label} · ${state.status === 'paused' ? 'Paused · ' : ''}${state.phase === 'rest' ? 'Rest' : state.config.exercises[state.exerciseIndex].label} ${format(state.remainingMs)} · round ${state.round}/${state.config.rounds}`;
      }
    }
    if (!target?.isConnected || !target.querySelector('#interval-phase')) return;
    const current = state?.config || config;
    const index = state?.exerciseIndex || 0;
    const exercise = current.exercises[index];
    const resting = state?.phase === 'rest';
    const complete = state?.status === 'complete';
    target.querySelector('#interval-phase').textContent = state?.status === 'complete' ? 'Session complete' : state?.status === 'paused' ? `Paused · ${state.phase}` : state?.phase === 'rest' ? 'Rest · next work period follows' : state?.status === 'running' ? 'Work' : 'Ready';
    target.querySelector('.interval-clock').dataset.phase = state?.phase || 'ready';
    target.querySelector('#interval-label').textContent = current.label;
    target.querySelector('#interval-exercise').textContent = complete ? 'Workout finished' : resting ? 'Rest' : exercise.label;
    target.querySelector('#interval-remaining').textContent = format(state?.remainingMs ?? exercise.workSeconds * 1000);
    target.querySelector('#interval-round').textContent = state?.status === 'complete' ? `${current.rounds} rounds finished` : `Round ${state?.round || 1} of ${current.rounds}`;
    const next = resting ? current.exercises[0].label : index < current.exercises.length - 1 ? current.exercises[index + 1].label : (state?.round || 1) === current.rounds ? 'Session complete' : current.restSeconds ? 'Rest' : current.exercises[0].label;
    target.querySelector('#interval-next').textContent = complete ? 'All exercises complete · no final rest' : `${resting ? '' : `Exercise ${index + 1} of ${current.exercises.length} · `}Up next: ${next}`;
    target.querySelector('#interval-progress').value = complete ? 1 : state ? 1 - state.remainingMs / ((resting ? current.restSeconds : exercise.workSeconds) * 1000) : 0;
    target.querySelector('[data-interval-action=toggle]').textContent = state?.status === 'running' ? 'Pause' : state?.status === 'paused' ? 'Resume' : state?.status === 'complete' ? 'Start again' : 'Start';
    target.querySelector('#interval-settings').disabled = active();
    target.querySelector('#interval-total').textContent = `Planned total ${format(intervalTotal(current))} · ${current.exercises.length} exercise${current.exercises.length === 1 ? '' : 's'} per round / ${current.restSeconds}s rest`;
    target.querySelector('#interval-notice').textContent = notice;
    target.querySelector('#interval-wake').textContent = wake ? 'Keeping the screen awake while this timer runs.' : 'Screen wake protection is used when your browser allows it.';
  }
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-interval-action]'); if (!button || !owner || button.matches(':disabled')) return;
    const action = button.dataset.intervalAction;
    if (action === 'toggle') { button.disabled = true; try { await toggle(); } finally { button.disabled = false; } }
    if (action === 'reset') reset();
    if (['add', 'remove', 'up', 'down'].includes(action)) editExercises(action, Number(button.dataset.index));
    if (action === 'sound') { const capturedOwner = owner; const ready = await audio.unlock(); if (owner !== capturedOwner) return; notice = !sound || !volume ? 'Enable sound and raise the sound volume to hear a preview.' : ready && audio.play(button.dataset.sound) ? 'Sound preview played. Check your device volume.' : 'This browser could not play the sound preview.'; paint(); }
  });
  function tick() {
    if (!owner || state?.status !== 'running') return;
    const result = advanceInterval(state, Date.now()); state = result.state;
    if (result.signal) audio.play(result.signal);
    if (state.status === 'complete') { releaseWake(); notice = 'Intervals complete. Log your actual performance in History when you’re ready.'; }
    const second = Math.ceil(state.remainingMs / 1000);
    if (second !== savedSecond || result.signal) { savedSecond = second; save(); }
    paint();
  }
  setInterval(tick, 200);
  document.addEventListener('visibilitychange', () => { tick(); save(); if (!document.hidden && state?.status === 'running') acquireWake(); });
  globalThis.addEventListener('pagehide', () => { tick(); save(); });
  return { setOwner, forget, render, paint, isActive: active };
}
