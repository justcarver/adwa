import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

// Minimal Chrome DevTools client for optional dependency-free browser smoke tests.
export async function openBrowser() {
  const profile = await mkdtemp(join(tmpdir(), 'adwa-browser-'));
  const child = spawn(process.env.CHROMIUM_PATH || 'chromium', [
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--no-first-run', '--disable-extensions', '--disable-background-networking',
    '--password-store=basic', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let socket;
  const stopped = once(child, 'exit').catch(() => {});
  const cleanup = async () => {
    socket?.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Chromium startup timed out: ${stderr.slice(-1000)}`)), 15000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Chromium exited ${code}: ${stderr.slice(-1000)}`)); });
      child.stderr.on('data', chunk => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
    });
    const { host } = new URL(endpoint);
    const pages = await fetch(`http://${host}/json/list`).then(response => response.json());
    const page = pages.find(target => target.type === 'page');
    if (!page) throw new Error('Chromium did not create a page');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let id = 0;
    const pending = new Map();
    const listeners = new Set();
    const errors = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      for (const listener of listeners) {
        if (message.method === listener.method) {
          listeners.delete(listener);
          clearTimeout(listener.timeout);
          listener.resolve(message.params);
        }
      }
      if (message.id) {
        const entry = pending.get(message.id);
        if (entry) { pending.delete(message.id); clearTimeout(entry.timeout); message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result); }
      } else if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
      } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
        // A logged-out /api/me response is expected during initial session discovery.
        if (!message.params.entry.text.includes('401')) errors.push(message.params.entry.text);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const timeout = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      pending.set(requestId, { resolve, reject, timeout });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const until = async (expression, label = expression) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Browser assertion timed out: ${label}`);
    };
    const waitForEvent = method => new Promise((resolve, reject) => {
      const listener = { method, resolve };
      listener.timeout = setTimeout(() => { listeners.delete(listener); reject(new Error(`CDP event timeout: ${method}`)); }, 10000);
      listeners.add(listener);
    });
    return { send, evaluate, until, waitForEvent, errors, close: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
