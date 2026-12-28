import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { openBrowser } from './browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'adwa-interval-ui-'));
const app = createApp({ dataDir, allowSignup: true });
const serve = app.server.listeners('request')[0];
const worker = await readFile(new URL('../web/sw.js', import.meta.url), 'utf8');
let version = 'interval-first', disconnected = false;
app.server.removeListener('request', serve);
app.server.on('request', (req, res) => {
  if (disconnected) { res.destroy(); return; }
  if (req.url === '/sw.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-store' }); res.end(`self.ADWA_BUILD_ID=${JSON.stringify(version)};\n${worker}`); }
  else serve(req, res);
});
let browser;
try {
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await openBrowser(); const { send, evaluate, until } = browser;
  await send('Network.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.timerTones=[];const Audio=window.AudioContext||window.webkitAudioContext;if(Audio){const original=Audio.prototype.createOscillator;Audio.prototype.createOscillator=function(){const node=original.call(this),start=node.start.bind(node);node.start=function(...args){timerTones.push(node.frequency.value);return start(...args)};return node}};` });
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill = (selector, value) => evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const formValue = (name, value) => fill(`#interval-form [name=${name}]`, value);
  const api = path => evaluate(`fetch(${JSON.stringify(path)}).then(r=>r.json())`);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: base });
  await until('document.querySelector("#auth-form [name=displayName]")');
  await fill('#auth-form [name=displayName]', 'Timer tester'); await fill('#auth-form [name=email]', 'timer@example.test'); await fill('#auth-form [name=password]', 'a-long-interval-test-password');
  await evaluate('document.querySelector("#auth-form").requestSubmit()');
  await until('document.querySelectorAll(".exercise-card").length===32');
  await until('Boolean(navigator.serviceWorker.controller)');
  await click('[data-view=timer]'); await until('document.querySelector("#interval-form")');
  assert.equal(await evaluate('document.querySelectorAll(".sidebar .nav-item").length'), 6);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  await formValue('label', 'Focus cycles'); await formValue('workSeconds', '1'); await formValue('restSeconds', '1'); await formValue('rounds', '2');
  await click('[data-interval-action=toggle]');
  await until('document.querySelector("#interval-phase").textContent.startsWith("Rest")', 'work end enters rest');
  await until('document.querySelector("#interval-round").textContent==="Round 2 of 2"', 'rest end starts work');
  await until('document.querySelector("#interval-phase").textContent==="Session complete"');
  assert.deepEqual(await evaluate('timerTones'), [880, 1100, 330, 880, 1100, 660, 880, 1320], 'real AudioContext schedules three distinct cue patterns');
  assert.equal((await api('/api/sessions')).sessions.length, 0, 'timer never invents completed workout performance');

  // A freely editable sequence, including ten exercises, rather than fixed A/B/C slots.
  await formValue('exerciseLabel', 'Sprint');
  await click('[data-interval-action=add]'); await formValue('exerciseLabel1', 'Squat'); await formValue('workSeconds1', '2');
  await click('[data-interval-action=add]'); await formValue('exerciseLabel2', 'Plank'); await formValue('workSeconds2', '1');
  for (let index = 3; index < 10; index++) await click('[data-interval-action=add]');
  assert.equal(await evaluate('document.querySelectorAll(".interval-exercise").length'), 10);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true, 'ten-exercise editor fits mobile');
  for (let index = 9; index >= 3; index--) await click(`[data-interval-action=remove][data-index="${index}"]`);
  await click('[data-interval-action=up][data-index="1"]');
  assert.equal(await evaluate('document.querySelector("[name=exerciseLabel]").value'), 'Squat');
  assert.equal(await evaluate('document.querySelector("[name=workSeconds]").value'), '2', 'reordering keeps exercise durations');
  await click('[data-interval-action=down][data-index="0"]');
  assert.equal(await evaluate('document.querySelector("#interval-total").textContent.startsWith("Planned total 0:09")'), true);
  await evaluate('timerTones=[]');
  await click('[data-interval-action=toggle]');
  assert.equal(await evaluate('document.querySelector("[data-interval-action=add]").matches(":disabled")'), true, 'sequence locked while running');
  await until('document.querySelector("#interval-exercise").textContent==="Squat"', 'next exercise follows without rest');
  assert.equal(await evaluate('document.querySelector("#interval-phase").textContent'), 'Work');
  assert.match(await evaluate('document.querySelector("#interval-next").textContent'), /Exercise 2 of 3 · Up next: Plank/);
  await until('document.querySelector("#interval-exercise").textContent==="Plank"');
  await until('document.querySelector("#interval-phase").textContent.startsWith("Rest")');
  assert.match(await evaluate('document.querySelector("#interval-next").textContent'), /Up next: Sprint/);
  await until('document.querySelector("#interval-round").textContent==="Round 2 of 2"');
  await until('document.querySelector("#interval-phase").textContent==="Session complete"');
  assert.deepEqual(await evaluate('timerTones'), [880, 1100, 1320, 880, 1320, 1320, 880, 1320, 330, 880, 1100, 1320, 880, 1320, 1320, 880, 1320, 660, 880, 1320], 'sequence cues distinguish next exercise, rest, round start and completion without final rest');

  // Pause on the second exercise and verify navigation/offline restore retain it.
  await formValue('workSeconds', '1'); await formValue('workSeconds1', '30'); await formValue('restSeconds', '5');
  await click('[data-interval-action=toggle]'); await until('document.querySelector("#interval-exercise").textContent==="Squat"');
  await click('[data-view=exercises]');
  assert.equal(await evaluate('document.querySelector("#timer-strip").hidden'), false, 'active timer survives navigation');
  await click('#timer-strip [data-view=timer]');
  await click('[data-interval-action=toggle]');
  const remaining = await evaluate('document.querySelector("#interval-remaining").textContent');
  await evaluate('new Promise(resolve=>setTimeout(resolve,1100))');
  assert.equal(await evaluate('document.querySelector("#interval-remaining").textContent'), remaining, 'paused countdown does not advance');

  version = 'interval-next';
  await evaluate('navigator.serviceWorker.getRegistration().then(reg=>reg.update())');
  await until('document.querySelector("[data-action=pwa-update]")');
  await click('[data-action=pwa-update]');
  assert.match(await evaluate('document.querySelector("#toast").textContent'), /Finish or reset/);
  assert.equal(await evaluate('navigator.serviceWorker.getRegistration().then(reg=>Boolean(reg.waiting))'), true, 'paused timer blocks update activation');

  disconnected = true;
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await send('Page.reload', { ignoreCache: true });
  await until('document.querySelectorAll(".exercise-card").length===32', 'offline cached shell reopens');
  await click('[data-view=timer]');
  assert.match(await evaluate('document.querySelector("#interval-phase").textContent'), /Paused/);
  assert.equal(await evaluate('document.querySelector("#interval-exercise").textContent'), 'Squat', 'offline reload restores the current exercise');
  assert.equal(await evaluate('document.querySelector("#interval-remaining").textContent'), remaining, 'paused timer restores offline');
  assert.match(await evaluate('document.querySelector("#interval-notice").textContent'), /restored paused/);
  await click('[data-interval-action=toggle]'); await until('document.querySelector("#interval-phase").textContent==="Work"');
  assert.deepEqual(await evaluate('timerTones'), [880, 1100], 'offline resumed sound needs no external audio files');
  await evaluate('window.confirm=()=>true'); await click('[data-interval-action=reset]');
  assert.equal(await evaluate('document.querySelector("#interval-form [name=workSeconds]").value'), '1', 'reset preserves settings after disabled fieldset');
  assert.equal(await evaluate('document.querySelector("#interval-form [name=workSeconds1]").value'), '30', 'reset preserves individual durations');
  assert.equal(await evaluate('document.querySelectorAll(".interval-exercise").length'), 3, 'reset preserves the sequence');
  assert.equal(await evaluate('document.querySelector("#interval-phase").textContent'), 'Ready');
  if (process.env.ADWA_SCREENSHOT_DIR) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    await writeFile(join(process.env.ADWA_SCREENSHOT_DIR, 'adwa-interval-390.png'), Buffer.from(data, 'base64'));
  }

  disconnected = false;
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  // Reload can legitimately activate a waiting worker as the old page closes.
  // Install another release to test explicit activation after the timer resets.
  version = 'interval-third';
  await evaluate('navigator.serviceWorker.getRegistration().then(reg=>reg.update())');
  await until('document.querySelector("[data-action=pwa-update]")', 'new release is ready after reconnect');
  await click('[data-action=pwa-update]');
  await until('!document.querySelector("[data-action=pwa-update]") && document.querySelectorAll(".exercise-card").length===32', 'update applied after reset');
  await click('[data-view=timer]'); assert.equal(await evaluate('document.querySelector("#interval-form [name=label]").value'), 'Focus cycles');

  const plank = (await api('/api/exercises')).exercises.find(row => row.name === 'Plank');
  await evaluate(`fetch('/api/routines',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Timed holds',items:[{exerciseId:${JSON.stringify(plank.id)},sets:3,durationSeconds:20}]})}).then(r=>r.json())`);
  await click('[data-action=sync-now]');
  await until('document.querySelectorAll("#interval-preset option").length===2');
  const preset = await evaluate('document.querySelector("#interval-preset option:nth-child(2)").value');
  await fill('#interval-preset', preset);
  assert.equal(await evaluate('document.querySelector("#interval-form [name=workSeconds]").value'), '20');
  assert.equal(await evaluate('document.querySelector("#interval-form [name=rounds]").value'), '3');
  assert.equal(await evaluate('document.querySelector("#interval-form [name=restSeconds]").value'), '5', 'preset preserves manual rest');

  await evaluate(`fetch('/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:'Other timer owner',email:'other-timer@example.test',password:'another-long-test-password'})})`);
  await send('Page.reload', { ignoreCache: true }); await until('document.querySelector(".profile-name")?.textContent==="Other timer owner"');
  await click('[data-view=timer]');
  assert.equal(await evaluate('document.querySelector("#interval-form [name=label]").value'), 'Workout intervals', 'timer settings are partitioned by account');
  assert.deepEqual(browser.errors.filter(error => !/^Failed to load resource: net::ERR_(INTERNET_DISCONNECTED|EMPTY_RESPONSE)$/.test(error)), []);
  console.log('Interval browser checks passed: customizable sequences up to ten exercises, add/remove/reorder, individual durations, four sounds, no final rest, sequence restoration, pause/navigation, offline restoration/audio, reset, update guard/activation, presets and account isolation.');
} finally { await browser?.close(); await app.close(); await rm(dataDir, { recursive: true, force: true }); }
