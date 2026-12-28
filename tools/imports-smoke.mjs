import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { openBrowser } from './browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'adwa-import-ui-'));
const calls = [];
const prose = 'This workout describes a pressing movement and a loaded carry. Extract the exercises described in this prose.';
const output = { name: 'AI workout', items: [
  { name: 'Push-up', sets: 3, reps: 8 },
  { name: 'Imported carry', instructions: 'Carry with steady steps.', equipment: ['dumbbell'], sets: 2, durationSeconds: 30 },
] };
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  calls.push({ path: req.url, bytes: Buffer.concat(chunks) });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(req.url.endsWith('/audio/transcriptions') ? { text: prose } : { choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] }));
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
let videoCalls = 0;
const app = createApp({
  dataDir,
  aiConfig: { mode: 'local', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, model: 'test-local-model', apiKey: 'test-server-only-secret', visionEnabled: true, videoEnabled: true, transcriptionModel: 'test-local-transcription' },
  readSource: async url => ({ url, contentType: 'text/html', text: `<article><p>${prose}</p></article>` }),
  prepareVideo: async sourceUrl => { videoCalls++; return { sourceUrl, audio: Buffer.from('audio fixture'), filename: 'audio.mp3', contentType: 'audio/mpeg' }; },
});
let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await openBrowser();
  const { send, evaluate, until } = browser;
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill = (selector, value) => evaluate(`(() => {const field=document.querySelector(${JSON.stringify(selector)}); field.value=${JSON.stringify(value)}; field.dispatchEvent(new Event('input',{bubbles:true})); field.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const submit = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`);
  const api = (path, method = 'GET', body) => evaluate(`fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'},${body === undefined ? '' : `body:${JSON.stringify(JSON.stringify(body))}`}}).then(r=>r.json())`);
  const openImport = async kind => {
    await click('[data-action=import]');
    await until('document.querySelector("#import-source-form")');
    await click(`[data-import-kind=${kind}]`);
    assert.equal(await evaluate('document.querySelector("#import-use-ai").checked'), false);
  };
  const extract = async () => { await submit('#import-source-form'); await until('document.querySelector("#import-review-form")', 'import review'); };
  const save = async name => {
    await fill('#import-review-form > .field [name=name]', name);
    await submit('#import-review-form');
    await until(`!document.querySelector('#modal').open && [...document.querySelectorAll('.routine-card h3')].some(n=>n.textContent===${JSON.stringify(name)})`, `saved ${name}`);
  };

  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: base });
  await until('document.querySelector("#auth-form [name=displayName]")');
  await fill('#auth-form [name=displayName]', 'Import Tester');
  await fill('#auth-form [name=email]', 'imports-browser@example.test');
  await fill('#auth-form [name=password]', 'a-long-import-test-password');
  await submit('#auth-form');
  await until('document.querySelectorAll(".exercise-card").length===32', 'automatic starter library');
  const starters = (await api('/api/exercises')).exercises;
  assert.equal(starters.length, 32);
  assert.ok(starters.filter(exercise => exercise.activityType === 'strength').every(exercise => exercise.demoUrl.startsWith('https://www.strengthlog.com/')));
  assert.deepEqual(starters.filter(exercise => ['walk','run'].includes(exercise.activityType)).map(exercise => exercise.name).sort(), ['Run','Walk']);
  await click('[aria-label="View Push-up"]');
  assert.equal(await evaluate('document.querySelector(".technique-link").href'), 'https://www.strengthlog.com/push-up/');
  assert.equal(await evaluate('document.querySelectorAll("iframe,video").length'), 0, 'no third-party video embeds');
  await click('#modal [data-action=close]');

  await click('[data-view=routines]');
  await click('.new-button');
  await fill('#routine-form [name=name]', 'Starter routine');
  await fill('#exercise-picker', starters.find(exercise => exercise.name === 'Deadlift').id);
  await click('[data-action=add-item]');
  await fill('.routine-item [name=reps]', '5');
  await submit('#routine-form');
  await until('!document.querySelector("#modal").open && document.querySelector(".routine-card")');

  await openImport('text');
  await fill('#import-text', 'Home circuit\nPush-up 3 x 10\nPlank 2 x 30 sec');
  await extract();
  assert.equal(calls.length, 0, 'unchecked consent makes no model calls');
  assert.equal((await api('/api/routines')).routines.length, 1, 'preview creates nothing');
  await click('[data-import-action=discard]');
  assert.equal((await api('/api/routines')).routines.length, 1, 'discard creates nothing');
  await openImport('text');
  await fill('#import-text', 'Home circuit\nPush-up 3 x 10\nPlank 2 x 30 sec');
  await fill('#import-source-form [name=url]', 'https://youtu.be/workout-source');
  await extract();
  await fill('[data-import-index="0"] [name=reps]', '14');
  await click('[data-import-action=down][data-index="0"]');
  await save('Reviewed text circuit');
  const textRoutine = (await api('/api/routines')).routines.find(routine => routine.name === 'Reviewed text circuit');
  assert.deepEqual(textRoutine.items.map(item => item.exercise.name), ['Plank', 'Push-up']);
  assert.equal(textRoutine.items[1].reps, 14);
  assert.equal(textRoutine.sourceUrl, 'https://youtu.be/workout-source');
  assert.equal((await api('/api/exercises')).exercises.length, 32, 'starters reused without duplicates');

  await openImport('url');
  await fill('#import-url', 'https://workout.example.test/strength');
  assert.equal(calls.length, 0);
  await click('#import-use-ai');
  await extract();
  assert.equal(calls.length, 1);
  assert.equal((await api('/api/exercises')).exercises.length, 32);
  assert.equal(await evaluate('document.body.textContent.includes("test-server-only-secret")'), false);
  await save('Reviewed AI routine');
  assert.equal((await api('/api/exercises')).exercises.length, 33);
  assert.equal((await api('/api/routines')).routines.find(routine => routine.name === 'Reviewed AI routine').sourceUrl, 'https://workout.example.test/strength');

  await openImport('image');
  assert.equal(await evaluate('document.querySelector("#import-extract").disabled'), true);
  await click('#import-use-ai');
  await evaluate(`(() => {
    const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
    const transfer=new DataTransfer(); transfer.items.add(new File([bytes],'workout.png',{type:'image/png'}));
    const input=document.querySelector('#import-image'); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await extract();
  assert.equal(calls.length, 2);
  assert.ok(JSON.parse(calls[1].bytes.toString()).messages[1].content.some(part => part.type === 'image_url'));
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 1000, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate('document.querySelector("#modal").scrollWidth<=document.querySelector("#modal").clientWidth'), true, 'review editor fits mobile');
  if (process.env.ADWA_SCREENSHOT_DIR) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.ADWA_SCREENSHOT_DIR, 'adwa-import-review-390.png'), Buffer.from(data, 'base64'));
  }
  await click('[data-import-action=discard]');

  await openImport('video');
  await fill('#import-url', 'https://www.youtube.com/watch?v=test-workout');
  await click('#import-use-ai');
  await extract();
  assert.equal(videoCalls, 1);
  assert.deepEqual(calls.slice(2).map(call => call.path), ['/v1/audio/transcriptions', '/v1/chat/completions']);
  assert.ok(await evaluate('document.querySelector("#import-review-form").textContent.includes("spoken audio")'));
  await click('[data-import-action=discard]');
  assert.equal((await api('/api/imports/status')).usage.userRemaining, 1);
  assert.equal((await api('/api/routines')).routines.length, 3);

  const wallPushup = starters.find(exercise => exercise.name === 'Wall push-up');
  await api(`/api/exercises/${wallPushup.id}`, 'DELETE');
  await send('Page.reload');
  await until('document.querySelector("[data-action=restore-starter]") && document.querySelectorAll(".exercise-card").length===32');
  const opened = browser.waitForEvent('Page.javascriptDialogOpening');
  const clicking = click('[data-action=restore-starter]');
  assert.match((await opened).message, /existing exercises and changes will be kept/);
  await send('Page.handleJavaScriptDialog', { accept: true });
  await clicking;
  await until('document.querySelectorAll(".exercise-card").length===33');
  assert.equal(calls.length, 4, 'save/restore never call AI');
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true, 'starter library fits mobile');
  assert.deepEqual(browser.errors, [], 'no browser exceptions or failed assets');
  console.log('Import browser smoke passed:32 starters, strength demonstrations and walk/run guidance, seeded routine, no-AI preview/discard/edit/save, local AI URL/photo/video, explicit consent, preserved sources, mobile review, and restoration.');
} finally {
  await browser?.close();
  await app.close();
  await new Promise(resolve => provider.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
}
