import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, connect } from 'node:net';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';

function reject(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    // Only global unicast. Exclude documentation, Teredo and 6to4 tunnels,
    // IPv4 mapping/translation, multicast, loopback, and local address space.
    const first = Number.parseInt(address.split(':')[0], 16);
    if (!(first >= 0x2000 && first <= 0x3fff)) return false;
    const value = address.toLowerCase();
    if (first === 0x2002) return false;
    if (first === 0x3fff && Number.parseInt(value.split(':')[1] || '0', 16) <= 0xfff) return false;
    if (/^2001:/.test(value)) {
      const second = Number.parseInt(value.split(':')[1] || '0', 16);
      if (second <= 0x1ff || second === 0xdb8) return false;
    }
    return true;
  }
  return false;
}

export function validateSourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\\\s\u0000-\u001f]/.test(value)) reject('Enter a public http or https source URL.');
  let url;
  try { url = new URL(value); } catch { reject('Enter a valid source URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    reject('Source links must use public http or https websites on standard ports, without credentials.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || /\.(localhost|local|internal)$/.test(hostname) ||
      (isIP(hostname) && !isPublicAddress(hostname))) reject('Private and reserved network addresses cannot be imported.');
  url.hash = '';
  return url;
}

export async function resolvePublicTarget(value, { lookup = dnsLookup, timeoutMs = 15000 } = {}) {
  const url = value instanceof URL ? validateSourceUrl(value.href) : validateSourceUrl(value);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let timer;
  let records;
  try {
    records = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('DNS timeout')), timeoutMs); }),
    ]);
  } catch { reject('The source host could not be resolved. Try pasted text or a screenshot.'); }
  finally { clearTimeout(timer); }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    reject('Private and reserved network addresses cannot be imported.');
  }
  return { url, hostname, address: records[0].address, family: records[0].family };
}

function pinnedOptions(target, extra = {}) {
  return {
    protocol: target.url.protocol,
    hostname: target.address,
    family: target.family,
    port: target.url.protocol === 'https:' ? 443 : 80,
    path: `${target.url.pathname}${target.url.search}`,
    servername: isIP(target.hostname) ? undefined : target.hostname,
    agent: false,
    ...extra,
  };
}

function download(target, { maxBytes, timeoutMs, requestImpl }) {
  return new Promise((resolve, fail) => {
    const transport = requestImpl || (target.url.protocol === 'https:' ? httpsRequest : httpRequest);
    const req = transport(pinnedOptions(target, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Host: target.url.host, 'User-Agent': 'ADWA/0.2 (workout import)', Accept: 'text/html,application/json,text/plain', 'Accept-Encoding': 'identity' },
    }), res => {
      res.on('error', () => fail(Object.assign(new Error('The source download was interrupted.'), { status: 422 })));
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code)) {
        resolve({ redirect: res.headers.location }); res.destroy(); req.destroy(); return;
      }
      if (code < 200 || code > 299) {
        fail(Object.assign(new Error('The source website could not be read. Try pasting its text or a screenshot.'), { status: 422 }));
        res.destroy(); req.destroy(); return;
      }
      if (Number(res.headers['content-length']) > maxBytes) {
        res.destroy(); fail(Object.assign(new Error('Source pages must be 2 MB or smaller.'), { status: 413 })); return;
      }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy(); req.destroy(); fail(Object.assign(new Error('Source pages must be 2 MB or smaller.'), { status: 413 }));
        } else chunks.push(chunk);
      });
      res.on('end', () => resolve({ headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', () => fail(Object.assign(new Error('The source website could not be reached within its time limit.'), { status: 422 })));
    req.end();
  });
}

export async function readPublicSource(value, { lookup = dnsLookup, requestImpl, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  let url = validateSourceUrl(value);
  const deadline = Date.now() + timeoutMs;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) reject('The source website timed out.', 422);
    const target = await resolvePublicTarget(url, { lookup, timeoutMs: remaining });
    const response = await download(target, { maxBytes, timeoutMs: Math.max(1, deadline - Date.now()), requestImpl });
    if ('redirect' in response) {
      if (!response.redirect || redirects === 3) reject('The source website redirected too many times.', 422);
      try { url = validateSourceUrl(new URL(response.redirect, url).href); }
      catch (error) { if (error.status) throw error; reject('The source website returned an invalid redirect.', 422); }
      continue;
    }
    const contentType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!['text/html', 'application/xhtml+xml', 'application/json', 'application/ld+json', 'text/plain'].includes(contentType)) {
      reject('This source is not a webpage or text document. Use a screenshot or the video import option.', 422);
    }
    let bytes = response.bytes;
    const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
    try {
      const options = { maxOutputLength: maxBytes };
      if (encoding === 'gzip') bytes = gunzipSync(bytes, options);
      else if (encoding === 'deflate') bytes = inflateSync(bytes, options);
      else if (encoding === 'br') bytes = brotliDecompressSync(bytes, options);
      else if (encoding !== 'identity') reject('Unsupported source encoding. Paste the workout text instead.', 422);
    } catch (error) { if (error.status) throw error; reject('The source document could not be decoded within the size limit.', 413); }
    return { url: url.href, contentType, text: bytes.toString('utf8') };
  }
}

// A per-import proxy ensures downloader metadata, redirects, and CDN connections
// receive the same DNS checks as webpage imports. CONNECT is pinned to one IP.
export async function createPublicProxy({ maxBytes = 40 * 1024 * 1024, lookup = dnsLookup } = {}) {
  const sockets = new Set();
  let closed = false;
  let transferred = 0;
  const track = socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(15000, () => socket.destroy());
    return socket;
  };
  const count = chunk => {
    transferred += chunk.length;
    if (transferred > maxBytes) for (const socket of sockets) socket.destroy();
  };
  const server = createServer(async (req, res) => {
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return; }
    try {
      const target = await resolvePublicTarget(req.url, { lookup });
      if (closed || res.destroyed) return;
      if (target.url.protocol !== 'http:') reject('Use CONNECT for HTTPS.');
      const headers = { Host: target.url.host };
      for (const name of ['user-agent', 'accept', 'accept-language', 'range']) if (req.headers[name]) headers[name] = req.headers[name];
      const outgoing = httpRequest(pinnedOptions(target, { method: req.method, headers, signal: AbortSignal.timeout(15000) }), incoming => {
        const responseHeaders = { ...incoming.headers };
        for (const name of ['connection', 'transfer-encoding', 'proxy-authenticate', 'set-cookie']) delete responseHeaders[name];
        res.writeHead(incoming.statusCode || 502, responseHeaders);
        incoming.on('data', count);
        incoming.on('error', () => res.destroy());
        incoming.pipe(res);
      });
      outgoing.on('socket', track);
      outgoing.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      outgoing.end();
    } catch { res.writeHead(403); res.end('Public destinations only'); }
  });
  server.on('connection', track);
  server.on('connect', async (req, socket, head) => {
    try {
      if (!/^(?:[A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\]):443$/.test(req.url)) reject('Only HTTPS tunnels are supported.');
      const target = await resolvePublicTarget(`https://${req.url}/`, { lookup });
      if (socket.destroyed) return;
      const upstream = track(connect({ host: target.address, family: target.family, port: 443 }));
      socket.once('close', () => upstream.destroy());
      upstream.once('error', () => socket.destroy());
      upstream.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.on('data', count);
        socket.on('data', count);
        socket.pipe(upstream); upstream.pipe(socket);
      });
    } catch { if (!socket.destroyed) socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  await new Promise((resolve, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
