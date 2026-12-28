// Run with npm run test:training; requires a local Chromium binary.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { openBrowser } from './browser.mjs';

const directory = await mkdtemp(join(tmpdir(), 'adwa-training-ui-'));
const app = createApp({ dataDir: directory });
let backendDisconnected = false;
const serve = app.server.listeners('request')[0];
app.server.removeListener('request', serve);
app.server.on('request', (request, response) => {
  // Chromium can send service-worker initiated requests outside page-scoped
  // CDP throttling after navigation. Refuse those connections as well, while
  // allowing this test's independent server-state observations.
  if (backendDisconnected && request.headers['x-adwa-test-observe'] !== 'training-smoke') request.socket.destroy();
  else serve(request, response);
});
let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await openBrowser();
  const { send, evaluate, until } = browser;
  const click = selector => until(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled) return false;
    button.click(); return true;
  })()`, `click ${selector}`);
  const fill = (selector, value) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const submit = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`);
  const direct = path => evaluate(`fetch(${JSON.stringify(path)}).then(async response => {
    if (!response.ok) throw new Error(await response.text()); return response.json();
  })`);
  const nav = async (view, selector) => {
    await click(`[data-view=${view}]`);
    await until(`document.querySelector(${JSON.stringify(selector)})`, `loaded ${view}`);
  };
  const saved = selector => until(`!document.querySelector('#modal').open && document.querySelector(${JSON.stringify(selector)})`, 'saved training form');
  const set = (item, name) => `[data-session-item="${item}"] [data-session-set="0"] [name="${name}"]`;
  const snapshot = async name => {
    if (!process.env.ADWA_SCREENSHOT_DIR) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.ADWA_SCREENSHOT_DIR, name), Buffer.from(data, 'base64'));
  };
  const assertPhoneLayout = async () => {
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'page fits phone');
    const items = await evaluate(`[...document.querySelectorAll('.sidebar .nav-item')].map(node => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, right: rect.right, y: rect.y, width: rect.width, height: rect.height };
    })`);
    assert.equal(items.length, 6);
    assert.ok(items.every(item => item.x >= 0 && item.right <= 390 && item.width > 0 && item.height > 0), 'all six navigation choices fit phone');
    assert.equal(new Set(items.map(item => item.y)).size, 2, 'phone navigation uses two visible rows');
  };

  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: base });
  await until('document.querySelector("#auth-form [name=displayName]")');
  await fill('#auth-form [name=displayName]', 'Training Tester');
  await fill('#auth-form [name=email]', 'training-browser@example.test');
  await fill('#auth-form [name=password]', 'a-long-training-test-password');
  await submit('#auth-form');
  await until('document.querySelectorAll(".exercise-card").length === 32');
  await until('navigator.serviceWorker.controller', 'service worker controls app');
  await assertPhoneLayout();
  const exercises = (await direct('/api/exercises')).exercises;
  const deadlift = exercises.find(exercise => exercise.name === 'Deadlift');
  const walk = exercises.find(exercise => exercise.activityType === 'walk');
  const run = exercises.find(exercise => exercise.activityType === 'run');

  // Create the template through the same editor used by a person.
  await nav('routines', '.new-button');
  await click('.new-button');
  await fill('#routine-form [name=name]', 'Strength and outdoors');
  for (const [index, exercise] of [deadlift, walk, run].entries()) {
    await fill('#exercise-picker', exercise.id);
    await click('[data-action=add-item]');
    await fill(`[data-index="${index}"].routine-item [name=sets]`, '1');
  }
  await fill('[data-index="0"].routine-item [name=reps]', '5');
  await fill('[data-index="0"].routine-item [name=weightKg]', '100');
  await fill('[data-index="1"].routine-item [name=distanceMeters]', '2000');
  await fill('[data-index="2"].routine-item [name=distanceMeters]', '5000');
  await submit('#routine-form');
  await saved('.routine-card');
  const routine = (await direct('/api/routines')).routines[0];

  await nav('plan', '[data-training-action=new-plan]');
  await click('[data-training-action=new-plan]');
  await fill('#schedule-routine', routine.id);
  await fill('#schedule-form [name=title]', 'Scheduled strength and outdoors');
  await fill('#schedule-form [name=scheduledTime]', '07:30');
  await submit('#schedule-form');
  await saved('.plan-card');
  let plan = (await direct('/api/schedules')).schedules[0];
  assert.equal(plan.routineId, routine.id);
  assert.equal(plan.routineSnapshot.items[0].weightKg, 100);
  assert.equal(plan.scheduledTime, '07:30');

  await click('[data-training-action=log-plan]');
  await until('document.querySelectorAll("[data-session-item]").length === 3');
  assert.equal(await evaluate(`[...document.querySelectorAll('.actual-grid input')].every(input => input.value === '')`), true, 'targets never prefill actual performance');
  assert.match(await evaluate('document.querySelector(".prescribed-target").textContent'), /100 kg/);
  await fill(set(0, 'reps'), '6');
  await fill(set(0, 'weightKg'), '80');
  await fill(set(1, 'distanceUnit'), 'mi'); // Unit choice rerenders while preserving previous actuals.
  await fill(set(1, 'distanceValue'), '1.5');
  await fill(set(1, 'durationMinutes'), '20');
  await fill(set(1, 'durationSeconds'), '5');
  await fill(set(1, 'steps'), '3000');
  await fill(set(2, 'distanceValue'), '5');
  await fill(set(2, 'durationMinutes'), '25');
  await fill(set(2, 'steps'), '6000');
  assert.equal(await evaluate('document.querySelector("#modal").scrollWidth <= document.querySelector("#modal").clientWidth'), true, 'actual performance form fits phone');
  await evaluate('document.querySelector("[data-session-item]").scrollIntoView({block:"start"})');
  await snapshot('adwa-training-editor-390.png');
  await submit('#session-form');
  await saved('.history-card');
  let sessions = (await direct('/api/sessions')).sessions;
  assert.equal(sessions.length, 1);
  const originalId = sessions[0].id;
  assert.equal(sessions[0].scheduleId, plan.id);
  assert.equal(sessions[0].items[0].sets[0].weightKg, 80);
  assert.equal(sessions[0].items[1].sets[0].distanceMeters, 2414, 'miles become whole meters');
  assert.equal(sessions[0].items[1].sets[0].durationSeconds, 1205);
  plan = (await direct('/api/schedules')).schedules[0];
  assert.equal(plan.status, 'completed');

  await nav('records', '.record-card');
  await until('document.querySelectorAll(".record-card").length === 3');
  assert.match(await evaluate('document.querySelector(".record-list").textContent'), /80 kg/);
  let records = await direct('/api/records');
  assert.equal(records.summary.totalSteps, 9000);
  assert.equal(records.summary.totalDistanceMeters, 7414);
  assert.equal(records.records.find(record => record.exerciseId === run.id).fastestTimes[0].durationSeconds, 1500);
  await assertPhoneLayout();
  await evaluate('document.querySelector(".record-card").scrollIntoView({block:"center"})');
  await snapshot('adwa-training-records-390.png');

  await nav('history', '[data-training-action=edit-session]');
  await click('[data-training-action=edit-session]');
  await fill(set(0, 'weightKg'), '90');
  await fill(set(0, 'reps'), '8');
  await submit('#session-form');
  await saved('.history-card');
  records = await direct('/api/records');
  assert.equal(records.records.find(record => record.exerciseId === deadlift.id).maxWeight.value, 90);
  assert.equal(records.records.find(record => record.exerciseId === deadlift.id).maxReps.value, 8);

  // Node's requests observe server state even while CDP disconnects the browser.
  const cookies = (await send('Network.getCookies', { urls: [base] })).cookies;
  const cookie = cookies.map(entry => `${entry.name}=${entry.value}`).join('; ');
  const serverRead = async path => {
    const response = await fetch(`${base}${path}`, { headers: { cookie, 'X-ADWA-Test-Observe': 'training-smoke' } });
    assert.equal(response.status, 200); return response.json();
  };
  await until('document.querySelector("#sync-bar .sync-label span").textContent.includes("up to date")', 'online queue is empty');
  backendDisconnected = true;
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await until('!navigator.onLine && document.querySelector("#sync-bar").textContent.includes("Offline")');
  await nav('plan', '[data-training-action=new-plan]');
  await click('[data-training-action=new-plan]');
  await fill('#schedule-form [name=title]', 'Offline evening walk');
  await submit('#schedule-form');
  await saved('.plan-card');
  await nav('history', '[data-training-action=quick-activity][data-activity=walk]');
  await click('[data-training-action=quick-activity][data-activity=walk]');
  await fill('#session-form [name=title]', 'Offline completed walk');
  await fill(set(0, 'distanceValue'), '2');
  await fill(set(0, 'durationMinutes'), '30');
  await fill(set(0, 'steps'), '3500');
  await submit('#session-form');
  await saved('.history-card');
  await click(`[data-training-action=edit-session][data-id="${originalId}"]`);
  await fill(set(0, 'weightKg'), '95');
  await submit('#session-form');
  await saved('.history-card');
  await until('document.querySelector("#sync-bar").textContent.includes("3 changes saved on this device")');
  assert.equal((await serverRead('/api/sessions')).sessions.length, 1, 'offline session not yet on server');
  assert.equal((await serverRead('/api/schedules')).schedules.length, 1, 'offline plan not yet on server');
  assert.equal((await serverRead('/api/records')).records.find(record => record.exerciseId === deadlift.id).maxWeight.value, 90, 'offline correction not yet on server');

  // This navigation really loses the document and reloads the complete SW shell.
  await send('Page.reload', { ignoreCache: true });
  await until('document.querySelectorAll(".exercise-card").length === 32', 'offline hard reload restores owner library');
  assert.equal(await evaluate('Boolean(navigator.serviceWorker.controller)'), true);
  await until('document.querySelector("#sync-bar").textContent.includes("3 changes saved on this device")', 'queue persisted across reload');
  assert.equal((await serverRead('/api/sessions')).sessions.length, 1, 'hard reload cannot upload offline work');
  await nav('history', '.history-card');
  await until('document.querySelectorAll(".history-card").length === 2', 'offline session restored');
  await click(`[data-training-action=edit-session][data-id="${originalId}"]`);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(set(0, 'weightKg'))}).value`), '95', 'offline correction restored');
  await click('[data-training-action=close]');
  await nav('records', '.record-card');
  assert.match(await evaluate('document.querySelector(".record-list").textContent'), /95 kg/);
  assert.match(await evaluate('document.querySelector(".summary-grid").textContent'), /12,500/);
  await assertPhoneLayout();
  await evaluate('document.querySelector(".record-card").scrollIntoView({block:"center"})');
  await snapshot('adwa-training-offline-records-390.png');

  backendDisconnected = false;
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await until('navigator.onLine');
  await click('[data-action=sync-now]');
  await until('document.querySelector("#sync-bar .sync-label span").textContent.includes("up to date")', 'reconnected queue acknowledged');
  const synchronized = await serverRead('/api/sessions');
  assert.equal(synchronized.sessions.length, 2);
  assert.equal(synchronized.sessions.find(session => session.id === originalId).items[0].sets[0].weightKg, 95);
  assert.equal(synchronized.sessions.filter(session => session.title === 'Offline completed walk').length, 1);
  assert.equal((await serverRead('/api/schedules')).schedules.length, 2);
  assert.equal((await serverRead('/api/records')).summary.totalDistanceMeters, 9414);
  await click('[data-action=sync-now]');
  await until('document.querySelector("#sync-bar .sync-label strong").textContent === "Connected"');
  assert.equal((await serverRead('/api/sessions')).sessions.length, 2, 'repeated sync creates no duplicate logs');
  assert.equal((await serverRead('/api/schedules')).schedules.length, 2, 'repeated sync creates no duplicate plans');
  const unexpected = browser.errors.filter(error => !/^Failed to load resource: net::ERR_(INTERNET_DISCONNECTED|EMPTY_RESPONSE)$/.test(error));
  assert.deepEqual(unexpected, [], 'no unexpected browser exceptions or asset failures');
  console.log('Training browser smoke passed: routine planning, blank actuals, strength/walk/run measurements, records/corrections, mobile layout, service-worker offline hard reload, durable plan/log/edit queue, and exactly-once resync.');
} finally {
  await browser?.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
