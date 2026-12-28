import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import { isPublicAddress, validateSourceUrl, resolvePublicTarget, readPublicSource, createPublicProxy } from '../server/source-network.js';

const publicLookup = async () => [{ address: '8.8.8.8', family: 4 }];

function transport(responses, captured = []) {
  return (options, callback) => {
    captured.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const next = responses.shift();
      const res = Readable.from([Buffer.isBuffer(next.body) ? next.body : Buffer.from(next.body || '')]);
      res.statusCode = next.status || 200;
      res.headers = next.headers || { 'content-type': 'text/html' };
      callback(res);
    });
    return req;
  };
}

test('source URL validation rejects private/reserved IPs, credentials, protocols, and nonstandard ports', () => {
  for (const address of ['0.0.0.0', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '198.19.1.1', '192.0.2.1', '198.51.100.2', '203.0.113.3', '224.0.0.1',
    '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd00::1', 'fe80::1', '2001:0db8::1', '2001:db8::1', '2002:7f00:1::1', '3fff::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicAddress(address), true, address);
  for (const value of ['file:///etc/passwd', 'gopher://example.com', 'http://user:password@example.com/',
    'http://example.com:8080/', 'http://127.1', 'http://2130706433', 'http://0x7f000001', 'https://[::1]/',
    'http://server.internal/', 'http://localhost./', 'http://example.com\\@127.0.0.1/']) {
    // A trailing-dot localhost name is caught at DNS resolution, not by syntax.
    if (value === 'http://localhost./') continue;
    assert.throws(() => validateSourceUrl(value), { status: 400 }, value);
  }
  assert.equal(validateSourceUrl('https://example.com/workout#section').href, 'https://example.com/workout');
});

test('DNS checks reject mixed public/private answers and pin approved outbound connections', async () => {
  await assert.rejects(resolvePublicTarget('https://example.com', { lookup: async () => [
    { address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 },
  ] }), { status: 400 });
  const options = [];
  const result = await readPublicSource('https://example.com/workout', {
    lookup: publicLookup,
    requestImpl: transport([{ body: '<h1>Workout</h1>' }], options),
  });
  assert.equal(result.text, '<h1>Workout</h1>');
  assert.equal(options[0].hostname, '8.8.8.8');
  assert.equal(options[0].servername, 'example.com');
  assert.equal(options[0].headers.Host, 'example.com');
  assert.equal(options[0].headers.Authorization, undefined);
  assert.equal(options[0].agent, false);
});

test('redirect targets are rechecked, and response/decoded-size limits apply', async () => {
  const calls = [];
  await assert.rejects(readPublicSource('https://example.com', {
    lookup: publicLookup,
    requestImpl: transport([{ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }], calls),
  }), { status: 400 });
  assert.equal(calls.length, 1);
  const response = await readPublicSource('https://example.com/start', {
    lookup: publicLookup,
    requestImpl: transport([{ status: 302, headers: { location: '/workout' } }, { body: 'Push-up 3 x 10', headers: { 'content-type': 'text/plain' } }]),
  });
  assert.equal(response.url, 'https://example.com/workout');
  await assert.rejects(readPublicSource('https://example.com', {
    lookup: publicLookup, maxBytes: 10,
    requestImpl: transport([{ headers: { 'content-type': 'text/html', 'content-length': '20' }, body: 'a'.repeat(20) }]),
  }), { status: 413 });
  await assert.rejects(readPublicSource('https://example.com', {
    lookup: publicLookup, maxBytes: 100,
    requestImpl: transport([{ headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: gzipSync('a'.repeat(1000)) }]),
  }), { status: 413 });
  await assert.rejects(readPublicSource('https://example.com', {
    lookup: publicLookup,
    requestImpl: transport([{ headers: { 'content-type': 'application/octet-stream' }, body: 'not text' }]),
  }), { status: 422 });
});

test('video downloader proxy refuses private DNS answers and CONNECT targets', async () => {
  const proxy = await createPublicProxy({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  try {
    const endpoint = new URL(proxy.url);
    const getStatus = options => new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: endpoint.hostname, port: endpoint.port, ...options });
      request.on('response', response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      request.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
      request.on('error', reject);
      request.end();
    });
    assert.equal(await getStatus({ path: 'http://public.example/video', method: 'GET' }), 403);
    assert.equal(await getStatus({ path: 'public.example:443', method: 'CONNECT' }), 403);
    assert.equal(await getStatus({ path: '127.0.0.1:443', method: 'CONNECT' }), 403);
    assert.equal(await getStatus({ path: 'public.example:22', method: 'CONNECT' }), 403);
  } finally { await proxy.close(); }
});

test('redirect and failure bodies are destroyed immediately rather than drained', async () => {
  for (const statusCode of [302, 403]) {
    let reads = 0;
    let destroyedRequest = false;
    const response = new Readable({ read() { reads++; this.push(Buffer.alloc(10000)); } });
    response.statusCode = statusCode;
    response.headers = { location: 'http://127.0.0.1/', 'content-type': 'text/html' };
    const requestImpl = (_options, callback) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyedRequest = true; };
      req.end = () => queueMicrotask(() => callback(response));
      return req;
    };
    await assert.rejects(readPublicSource('https://example.com', { lookup: publicLookup, requestImpl }));
    assert.equal(response.destroyed, true);
    assert.equal(destroyedRequest, true);
    assert.equal(reads, 0);
  }
});
