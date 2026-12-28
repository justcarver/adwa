import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const RESPONSE_LIMIT = 2 * 1024 * 1024;

function configurationError(message) {
  return new Error(`AI configuration: ${message}`);
}

function boolean(value, name, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw configurationError(`${name} must be true or false.`);
}

function integer(value, name, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw configurationError(`${name} must be between ${min} and ${max}.`);
  return parsed;
}

function string(value, name, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > 4096) throw configurationError(`${name} must be text with at most 4096 characters.`);
  return value.trim();
}

/** True only for loopback and private LAN addresses, including IPv4-mapped IPv6. */
export function isLocalAddress(address) {
  address = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (address.startsWith('::ffff:')) {
    const suffix = address.slice(7);
    if (isIP(suffix) === 4) return isLocalAddress(suffix);
    const pieces = suffix.split(':');
    if (pieces.length === 2 && pieces.every(value => /^[\da-f]{1,4}$/.test(value))) {
      const number = parseInt(pieces[0], 16) * 65536 + parseInt(pieces[1], 16);
      return isLocalAddress(`${number >>> 24}.${(number >>> 16) & 255}.${(number >>> 8) & 255}.${number & 255}`);
    }
  }
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
  }
  return isIP(address) === 6 && (address === '::1' || /^(?:fc|fd)/.test(address));
}

export function normalizeAiConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw configurationError('settings must be an object.');
  const mode = input.mode ?? 'disabled';
  if (!['disabled', 'local', 'cloud'].includes(mode)) throw configurationError('ADWA_AI_MODE must be disabled, local, or cloud.');
  const config = {
    mode,
    baseUrl: string(input.baseUrl, 'ADWA_AI_BASE_URL') || (mode === 'cloud' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434/v1'),
    apiKey: string(input.apiKey, 'ADWA_AI_API_KEY'),
    model: string(input.model, 'ADWA_AI_MODEL'),
    visionEnabled: boolean(input.visionEnabled, 'ADWA_AI_VISION_ENABLED'),
    videoEnabled: boolean(input.videoEnabled, 'ADWA_AI_VIDEO_ENABLED'),
    transcriptionModel: string(input.transcriptionModel, 'ADWA_AI_TRANSCRIPTION_MODEL'),
    maxOutputTokens: integer(input.maxOutputTokens, 'ADWA_AI_MAX_OUTPUT_TOKENS', 4000, 256, 16000),
    dailyLimit: integer(input.dailyLimit, 'ADWA_AI_DAILY_LIMIT', 20, 1, 10000),
    perUserDailyLimit: integer(input.perUserDailyLimit, 'ADWA_AI_USER_DAILY_LIMIT', 5, 1, 10000),
    timeoutMs: integer(input.timeoutMs, 'ADWA_AI_TIMEOUT_MS', 90000, 100, 300000),
  };
  if (mode !== 'disabled') {
    if (!config.model || config.model.length > 200) throw configurationError('set ADWA_AI_MODEL explicitly before enabling AI.');
    if (mode === 'local' && [config.model, config.transcriptionModel].some(model => /(?::cloud|-cloud)(?:$|:)/i.test(model))) throw configurationError('local mode cannot use a model explicitly marked as cloud-routed.');
    if (config.videoEnabled && !config.transcriptionModel) throw configurationError('video imports need ADWA_AI_TRANSCRIPTION_MODEL.');
    let url;
    try { url = new URL(config.baseUrl); } catch { throw configurationError('ADWA_AI_BASE_URL must be an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw configurationError('ADWA_AI_BASE_URL must use HTTP(S), with no credentials, query, or fragment.');
    }
    if (mode === 'cloud' && (url.protocol !== 'https:' || !config.apiKey)) throw configurationError('cloud mode requires HTTPS and ADWA_AI_API_KEY.');
    if (/[\u0000-\u001f\u007f]/.test(config.apiKey)) throw configurationError('ADWA_AI_API_KEY must not contain control characters.');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (mode === 'local' && isIP(host) && !isLocalAddress(host)) throw configurationError('local mode requires a loopback or private LAN endpoint.');
    config.baseUrl = url.href.replace(/\/+$/, '');
  }
  return Object.freeze(config);
}

export function readAiConfig(env = process.env) {
  return normalizeAiConfig({
    mode: env.ADWA_AI_MODE,
    baseUrl: env.ADWA_AI_BASE_URL,
    apiKey: env.ADWA_AI_API_KEY,
    model: env.ADWA_AI_MODEL,
    visionEnabled: env.ADWA_AI_VISION_ENABLED,
    videoEnabled: env.ADWA_AI_VIDEO_ENABLED,
    transcriptionModel: env.ADWA_AI_TRANSCRIPTION_MODEL,
    maxOutputTokens: env.ADWA_AI_MAX_OUTPUT_TOKENS,
    dailyLimit: env.ADWA_AI_DAILY_LIMIT,
    perUserDailyLimit: env.ADWA_AI_USER_DAILY_LIMIT,
    timeoutMs: env.ADWA_AI_TIMEOUT_MS,
  });
}

function providerError(status, message) {
  const error = new Error(message);
  error.status = status;
  error.expose = true;
  return error;
}

async function providerRequest(config, route, bytes, contentType) {
  const url = new URL(`${config.baseUrl}/${route}`);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let pinned;
  if (config.mode === 'local') {
    let timer;
    try {
      const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await Promise.race([
        lookup(hostname, { all: true, verbatim: true }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(providerError(504, 'The local AI provider could not be reached in time.')), config.timeoutMs); }),
      ]);
      if (!addresses.length || addresses.some(entry => !isLocalAddress(entry.address))) throw providerError(400, 'Local AI mode only connects to loopback or private LAN addresses. Check the configured endpoint.');
      pinned = addresses[0];
    } catch (error) {
      if (error.status) throw error;
      throw providerError(502, 'The local AI provider could not be resolved. Check the server configuration.');
    } finally { clearTimeout(timer); }
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const options = {
      method: 'POST', agent: false,
      headers: { 'Content-Type': contentType, 'Content-Length': bytes.length, Accept: 'application/json', ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
      ...(pinned ? {
        family: pinned.family,
        lookup(_host, lookupOptions, callback) {
          if (typeof lookupOptions === 'function') callback = lookupOptions;
          callback(null, lookupOptions?.all ? [pinned] : pinned.address, pinned.family);
        },
      } : {}),
    };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        finish(providerError(502, `The AI provider rejected the request (${response.statusCode}). Check its model and server configuration. No retry was made.`));
        request.destroy();
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > RESPONSE_LIMIT) { finish(providerError(502, 'The AI provider returned too much data. No retry was made.')); response.destroy(); }
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { finish(providerError(502, 'The AI provider returned an invalid response. No retry was made.')); }
      });
      response.on('error', () => finish(providerError(502, 'The AI provider connection ended unexpectedly. No retry was made.')));
    });
    const timer = setTimeout(() => { finish(providerError(504, 'The AI provider timed out. No retry was made.')); request.destroy(); }, config.timeoutMs);
    request.on('error', () => finish(providerError(502, 'The AI provider could not be reached. Check the server configuration. No retry was made.')));
    request.end(bytes);
  });
}

export async function generateDraft(config, messages) {
  const result = await providerRequest(config, 'chat/completions', Buffer.from(JSON.stringify({
    model: config.model,
    messages,
    max_tokens: config.maxOutputTokens,
    response_format: { type: 'json_object' },
  })), 'application/json');
  const choice = result.choices?.[0];
  if (choice?.finish_reason === 'length') throw providerError(502, 'The AI response reached the output limit. Try a smaller workout; no retry was made.');
  const content = choice?.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
  if (!text.trim()) throw providerError(502, 'The AI provider returned no workout JSON. No retry was made.');
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')); }
  catch { throw providerError(502, 'The AI provider did not return valid workout JSON. No retry was made.'); }
}

export async function transcribeVideo(config, video) {
  if (!Buffer.isBuffer(video?.audio) || !video.audio.length || video.audio.length > 20 * 1024 * 1024) throw providerError(400, 'The video audio is empty or exceeds the 20 MB transcription limit.');
  const form = new FormData();
  form.append('model', config.transcriptionModel);
  form.append('response_format', 'json');
  form.append('file', new Blob([video.audio], { type: video.contentType || 'audio/mpeg' }), 'audio.mp3');
  const request = new Request('http://localhost', { method: 'POST', body: form });
  const bytes = Buffer.from(await request.arrayBuffer());
  const result = await providerRequest(config, 'audio/transcriptions', bytes, request.headers.get('content-type'));
  if (typeof result.text !== 'string' || !result.text.trim()) throw providerError(502, 'The video did not produce a usable transcript. Try pasted text or screenshots instead.');
  return result.text.slice(0, 50000);
}
