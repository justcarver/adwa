import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { openBrowser } from './browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'adwa-ui-'));
const app = createApp({ dataDir, requireSetupCode: true, seedCatalog: false });
let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await openBrowser();
  const { send, evaluate, until } = browser;
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill = (selector, value) => evaluate(`(() => { const field=document.querySelector(${JSON.stringify(selector)}); field.value=${JSON.stringify(value)}; field.dispatchEvent(new Event('input',{bubbles:true})); field.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const submit = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`);
  const api = path => evaluate(`fetch(${JSON.stringify(path)}).then(r=>r.json())`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: base });
  await until('document.querySelector("#auth-form [name=displayName]")', 'first-account setup form');
  await fill('#auth-form [name=setupCode]', (await readFile(join(dataDir, 'setup-code.txt'), 'utf8')).trim());
  await fill('#auth-form [name=displayName]', 'ADWA Tester');
  await fill('#auth-form [name=email]', 'browser@example.com');
  await fill('#auth-form [name=password]', 'a-long-browser-test-password');
  await submit('#auth-form');
  await until('document.querySelector(".empty-state [data-action=new]")', 'signed-in empty library');

  async function addExercise({ name, equipment = '', instructions = '', image = false }) {
    await click('.new-button');
    await until('document.querySelector("#exercise-form")');
    await fill('#exercise-form [name=name]', name);
    await fill('#exercise-form [name=instructions]', instructions);
    await fill('#exercise-form [name=equipment]', equipment);
    await fill('#exercise-form [name=tags]', 'strength, home');
    if (image) {
      await evaluate(`(() => {
        const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
        const transfer=new DataTransfer(); transfer.items.add(new File([bytes],'movement.png',{type:'image/png'}));
        const input=document.querySelector('#exercise-form [name=imageFile]'); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
    }
    await submit('#exercise-form');
    await until(`!document.querySelector('#modal').open && [...document.querySelectorAll('.exercise-card h3')].some(n=>n.textContent===${JSON.stringify(name)})`, `saved exercise ${name}`);
  }
  await addExercise({ name: 'Goblet squat', equipment: 'dumbbell, bench', instructions: 'Brace your core. Lower with control.' });
  await addExercise({ name: 'Plank', instructions: 'Hold steady. <img src=x onerror="window.adwaUnsafe=true">', image: true });
  assert.equal(await evaluate('window.adwaUnsafe'), undefined, 'exercise text must remain inert');
  await until('[...document.images].every(img => img.complete && img.naturalWidth > 0)', 'uploaded image displayed');

  await click('[data-action=toggle-exclude]');
  await fill('#exclude-filter', 'DUMBBELL');
  await until('document.querySelectorAll(".exercise-card").length===1 && document.querySelector(".exercise-card h3")?.textContent==="Plank"', 'equipment exclusions');
  await fill('#exclude-filter', '');
  await until('document.querySelectorAll(".exercise-card").length===2');
  await fill('#search', 'no matching exercise');
  await until('document.querySelector(".empty-state [data-action=clear-filters]")', 'search no-results state');
  await click('[data-action=clear-filters]');

  await click('[data-view=routines]');
  await click('.new-button');
  await fill('#routine-form [name=name]', 'Home strength');
  await fill('#routine-form [name=description]', 'A deliberate session in the living room.');
  const exercises = (await api('/api/exercises')).exercises;
  const squat = exercises.find(record => record.name === 'Goblet squat');
  const plank = exercises.find(record => record.name === 'Plank');
  await fill('#exercise-picker', squat.id);
  await click('[data-action=add-item]');
  await fill('.routine-item [name=reps]', '12');
  await fill('.routine-item [name=weightKg]', '16');
  await fill('.routine-item [name=notes]', 'Rest 60 seconds.');
  await fill('#exercise-picker', plank.id);
  await click('[data-action=add-item]');
  await fill('.routine-item[data-index="1"] [name=durationSeconds]', '45');
  await click('[data-action=move-down][data-index="0"]');
  assert.equal(await evaluate('document.querySelector(".routine-item:nth-child(2) [name=reps]").value'), '12', 'reordering preserves draft fields');
  await submit('#routine-form');
  await until('!document.querySelector("#modal").open && document.querySelector(".routine-card h3")?.textContent==="Home strength"', 'saved routine');
  let routine = (await api('/api/routines')).routines[0];
  assert.deepEqual(routine.items.map(item => item.exerciseId), [plank.id, squat.id]);
  assert.equal(routine.items[0].durationSeconds, 45);
  assert.equal(routine.items[0].reps, null);
  assert.equal(routine.items[1].weightKg, 16);
  assert.equal(routine.items[1].notes, 'Rest 60 seconds.');
  await click('.routine-card [data-action=detail]');
  await until('document.querySelectorAll(".lineup-item").length===2', 'routine detail');
  await click('#modal [data-action=edit]');
  await fill('#routine-form [name=name]', 'Home strength A');
  await submit('#routine-form');
  await until('!document.querySelector("#modal").open && document.querySelector(".routine-card h3")?.textContent==="Home strength A"');

  await click('[data-action=profile]');
  await fill('#profile-form [name=displayName]', 'Stronger Tester');
  await submit('#profile-form');
  await until('document.querySelector(".profile-name")?.textContent==="Stronger Tester"');
  await send('Page.reload');
  await until('document.querySelector(".profile-name")?.textContent==="Stronger Tester"', 'session persisted across reload');

  for (const width of [1440, 390]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, `layout fits ${width}px viewport`);
    if (process.env.ADWA_SCREENSHOT_DIR) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      await writeFile(join(process.env.ADWA_SCREENSHOT_DIR, `adwa-${width}.png`), Buffer.from(data, 'base64'));
    }
  }

  await click('[data-view=routines]');
  await click('.routine-card [data-action=edit]');
  assert.equal(await evaluate('document.querySelector("#modal").scrollWidth <= document.querySelector("#modal").clientWidth'), true, 'routine editor fits mobile dialog');
  assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'routine editor fits mobile viewport');
  await click('#modal [data-action=close]');

  await click('[data-action=profile]');
  await click('[data-action=logout]');
  await until('document.querySelector("#auth-form") && !document.querySelector("#auth-form [name=displayName]")', 'signed out with registration closed');
  await fill('#auth-form [name=email]', 'browser@example.com');
  await fill('#auth-form [name=password]', 'a-long-browser-test-password');
  await submit('#auth-form');
  await until('document.querySelector(".profile-name")?.textContent==="Stronger Tester"', 'signed in again');
  assert.equal((await api('/api/routines')).routines[0].name, 'Home strength A');

  async function deleteWithConfirmation(selector, expectedName) {
    const opened = browser.waitForEvent('Page.javascriptDialogOpening');
    const clicking = click(selector);
    const dialog = await opened;
    assert.match(dialog.message, new RegExp(expectedName));
    await send('Page.handleJavaScriptDialog', { accept: true });
    await clicking;
    await until('!document.querySelector("#modal").open', 'delete completed');
  }
  await click('[data-view=routines]');
  await click('.routine-card [data-action=detail]');
  await deleteWithConfirmation('#modal [data-action=delete]', 'Home strength A');
  await until('document.querySelectorAll(".routine-card").length===0');
  await click('[data-view=exercises]');
  await click(`[aria-label="Edit Goblet squat"]`);
  await fill('#exercise-form [name=instructions]', 'Keep your heels planted.');
  await submit('#exercise-form');
  await until('!document.querySelector("#modal").open && document.querySelector(".exercise-card p")?.textContent==="Keep your heels planted."');
  await click(`[aria-label="View Goblet squat"]`);
  await deleteWithConfirmation('#modal [data-action=delete]', 'Goblet squat');
  await until('document.querySelectorAll(".exercise-card").length===1');
  assert.equal((await api('/api/exercises')).exercises[0].name, 'Plank');
  assert.deepEqual(browser.errors, [], 'no browser exceptions, CSP failures, or failed asset loads');
  console.log('Browser smoke passed: setup, exercises, uploaded image, exclusions/search, ordered routine creation/edit, profile, reload, mobile layout/editor, logout/login, and confirmed deletion.');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
