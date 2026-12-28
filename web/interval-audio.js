export const INTERVAL_TONES = Object.freeze({
  work: [[880, 0, .14], [1100, .19, .16]],
  next: [[1320, 0, .12], [880, .17, .12], [1320, .34, .16]],
  rest: [[330, 0, .38]],
  complete: [[660, 0, .18], [880, .24, .18], [1320, .48, .4]],
});

export function createIntervalAudio() {
  let context = null, enabled = true, volume = .5;
  const active = new Set();
  function stop() { for (const source of active) { try { source.stop(); } catch {} } active.clear(); }
  function configure(options) { enabled = options.enabled; volume = options.volume; if (!enabled || !volume) stop(); }
  async function unlock() {
    if (!enabled || !volume) return true;
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) return false;
    try { context ||= new Audio(); if (context.state !== 'running') await context.resume(); return context.state === 'running'; }
    catch { return false; }
  }
  function play(kind) {
    if (!enabled || !volume || context?.state !== 'running' || !INTERVAL_TONES[kind]) return false;
    stop();
    for (const [frequency, offset, duration] of INTERVAL_TONES[kind]) {
      const oscillator = context.createOscillator(), gain = context.createGain();
      const start = context.currentTime + offset;
      oscillator.type = 'sine'; oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(volume * .25, start + .015);
      gain.gain.linearRampToValueAtTime(0, start + duration);
      oscillator.connect(gain); gain.connect(context.destination);
      active.add(oscillator);
      oscillator.onended = () => { active.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(start); oscillator.stop(start + duration + .02);
    }
    return true;
  }
  function dispose() { stop(); const old = context; context = null; old?.close().catch(() => {}); }
  return { configure, unlock, play, stop, dispose };
}
