import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { openBrowser } from './browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'adwa-pwa-'));
const app = createApp({ dataDir, seedCatalog: false });
const serve = app.server.listeners('request')[0];
const worker = await readFile(new URL('../web/sw.js', import.meta.url), 'utf8');
let version = 'initial';
let disconnected = false;
app.server.removeListener('request', serve);
app.server.on('request', (req, res) => {
  // CDP alone can leave a new document's requests reachable after reload.
  // Refuse the backend too, so the update proves retention while truly offline.
  if (disconnected) { res.destroy(); return; }
  if (req.url === '/pwa-test') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><head><title>ADWA PWA test</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"></head><body>Isolated PWA update test</body></html>');
  } else if (req.url === '/sw.js') {
    // Simulate a new release without changing repository files during tests.
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store', 'Service-Worker-Allowed': '/' });
    res.end(`self.ADWA_BUILD_ID=${JSON.stringify(version)};\n${worker}`);
  } else serve(req, res);
});
let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await openBrowser();
  const { send, evaluate, until } = browser;
  await send('Network.enable');
  await send('Page.navigate', { url: `${base}/pwa-test` });
  await until('document.readyState === "complete"');
  await evaluate(`(async () => {
    const result=await fetch('/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:'PWA tester',email:'pwa@example.test',password:'a-long-pwa-test-password'})});
    if(!result.ok)throw new Error(await result.text());
    window.user=(await result.json()).user;
    window.networkDisabled=false;
    window.client=(await import('/offline.js')).createOfflineClient({fetchImpl:(...args)=>networkDisabled?Promise.reject(new TypeError('Simulated offline')):fetch(...args)});
    await client.initialize();await client.setUser(user);
    window.pwa=(await import('/pwa.js')).initializePwa();
    window.unsavedDraft='keep this form';
  })()`);
  await until('Boolean(navigator.serviceWorker.controller)', 'first shell installation');
  const manifest = await send('Page.getAppManifest');
  assert.deepEqual(manifest.errors, []);
  const parsed = JSON.parse(manifest.data);
  assert.equal(parsed.display, 'standalone');
  assert.equal(parsed.scope, '/');
  const installability = await send('Page.getInstallabilityErrors');
  assert.deepEqual(installability.installabilityErrors, [], 'Chromium accepts the app as installable');
  for (const size of [192, 512]) {
    assert.equal(await evaluate(`new Promise(resolve=>{const img=new Image();img.onload=()=>resolve(img.width===${size}&&img.height===${size});img.onerror=()=>resolve(false);img.src='/icons/icon-${size}.png';})`), true);
  }
  await evaluate(`(async()=>{networkDisabled=true;await client.request('/api/exercises',{method:'POST',body:JSON.stringify({name:'Pending through update',activityType:'strength',tags:[],equipment:[]})});})()`);
  const before = await evaluate('client.exportPending()');
  assert.equal(await evaluate('client.getState().pendingCount'), 1);
  version = 'next-release';
  await evaluate('navigator.serviceWorker.getRegistration().then(reg=>reg.update())');
  await until('pwa.getState().updateAvailable', 'waiting update');
  assert.equal(await evaluate('unsavedDraft'), 'keep this form', 'updates must not reload an active form');
  assert.deepEqual(JSON.parse(await evaluate('client.exportPending()')).operations, JSON.parse(before).operations, 'waiting update preserves frozen queue');
  disconnected = true;
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await evaluate('client.sync()');
  // The explicit UI action calls this controller after its unsaved-form check.
  await evaluate('pwa.applyUpdate()');
  await until('document.querySelector(".exercise-card h3")?.textContent === "Pending through update"', 'updated shell reopens offline with queued work');
  const after = await evaluate(`(async()=>{window.inspect=(await import('/offline.js')).createOfflineClient();await inspect.initialize();return inspect.exportPending();})()`);
  assert.deepEqual(JSON.parse(after).operations, JSON.parse(before).operations, 'update and offline reload preserve operation identity and payload');
  assert.equal(await evaluate(`(async()=>{const keys=await caches.keys();return keys.includes('adwa-shell-next-release')&&!keys.includes('adwa-shell-initial');})()`), true);
  assert.equal(await evaluate(`(async()=>{for(const key of await caches.keys()){const cache=await caches.open(key);if((await cache.keys()).some(req=>new URL(req.url).pathname.startsWith('/api/')))return false;}return true;})()`), true, 'private API responses are never in the shell cache');
  disconnected = false;
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  try {
    await until('(async()=>{await inspect.sync();return inspect.getState().pendingCount===0;})()', 'reconnection drains the queue across active clients');
  } catch (error) {
    console.error('Reconnect state:', await evaluate('({client:inspect.getState(),bar:document.querySelector("#sync-bar")?.textContent,online:navigator.onLine})'));
    throw error;
  }
  assert.equal(await evaluate('fetch("/api/exercises").then(r=>r.json()).then(body=>body.exercises.length)'), 1);
  await evaluate('inspect.sync()');
  assert.equal(await evaluate('fetch("/api/exercises").then(r=>r.json()).then(body=>body.exercises.length)'), 1);
  assert.deepEqual(browser.errors.filter(error => !/^Failed to load resource: net::ERR_(INTERNET_DISCONNECTED|EMPTY_RESPONSE)$/.test(error)), []);
  console.log('PWA smoke passed: valid manifest/icons, atomic shell, waiting update preserves form and queue, explicit offline update/reopen, private API exclusion, exactly-once resync.');
} finally {
  if (browser) await browser.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
