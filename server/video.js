import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicProxy, resolvePublicTarget, validateSourceUrl } from './source-network.js';

const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'instagram.com', 'tiktok.com', 'vimeo.com'];

function problem(message, status = 422) { return Object.assign(new Error(message), { status }); }

export function validateVideoUrl(value) {
  const url = validateSourceUrl(value);
  if (url.protocol !== 'https:' || !VIDEO_HOSTS.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw problem('Video import supports public HTTPS YouTube, Instagram, TikTok, and Vimeo links. You can paste a transcript from other sources.', 400);
  }
  return url;
}

export function runVideoTool(command, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    // No shell, inherited stdin, provider secrets, user config, or external tools.
    const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: cwd || tmpdir() };
    const child = spawn(command, args, { cwd, env, shell: false, stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
    let timer;
    let stderr = '';
    const stop = () => {
      try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
    };
    timer = setTimeout(() => { stop(); reject(problem('Video processing timed out. Try a shorter clip, a screenshot, or pasted transcript.')); }, timeoutMs);
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString(); });
    child.once('error', error => {
      clearTimeout(timer);
      reject(problem(error.code === 'ENOENT' ? 'Video import needs yt-dlp and ffmpeg installed on the app server. Pasted transcripts and screenshots work without these tools.' : 'Video processing could not start.'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(problem('The public video could not be processed. It may require sign-in, be too long, or be unavailable. Try a screenshot or paste its transcript.'));
    });
  });
}

export async function preparePublicVideo(value, { runTool = runVideoTool, resolveTarget = resolvePublicTarget, openProxy = createPublicProxy } = {}) {
  const url = validateVideoUrl(value);
  await resolveTarget(url);
  const directory = await mkdtemp(join(tmpdir(), 'adwa-video-'));
  let proxy;
  try {
    proxy = await openProxy();
    await runTool('yt-dlp', [
      '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress', '--no-warnings',
      '--socket-timeout', '15', '--retries', '0', '--fragment-retries', '0', '--extractor-retries', '0',
      '--no-js-runtimes', '--js-runtimes', 'node', '--no-remote-components', '--downloader', 'native', '--proxy', proxy.url,
      '--max-filesize', '25M', '--match-filters', 'duration <= 300 & !is_live',
      '--format', 'worstaudio/worst', '--restrict-filenames',
      '--output', join(directory, 'source.%(ext)s'), '--', url.href,
    ], { cwd: directory, timeoutMs: 120000 });
    // Stop downloader network access before invoking ffmpeg on a local file.
    await proxy.close(); proxy = null;
    const files = (await readdir(directory)).filter(name => /^source\.(mp4|m4a|webm|mkv|mp3|aac|ogg|opus|wav)$/i.test(name));
    if (files.length !== 1) throw problem('No usable clip was found. Use a public video up to five minutes long, or paste a transcript.');
    const input = join(directory, files[0]);
    if ((await stat(input)).size > 25 * 1024 * 1024) throw problem('Video clips must be 25 MB or smaller.');
    const bytes = await readFile(input);
    const container = bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ||
      bytes.subarray(4, 8).toString() === 'ftyp' || bytes.subarray(0, 3).toString() === 'ID3' ||
      bytes.subarray(0, 4).toString() === 'OggS' ||
      (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') ||
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    if (!container) throw problem('The downloaded clip is not a supported audio or video file. Paste its transcript instead.');
    const output = join(directory, 'audio.mp3');
    await runTool('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
      '-i', input, '-t', '300', '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-fs', '4194304', '-y', output,
    ], { cwd: directory, timeoutMs: 30000 });
    const audio = await readFile(output);
    if (!audio.length || audio.length >= 4194304) throw problem('The audio could not be extracted within the clip size limit.');
    return { audio, filename: 'audio.mp3', contentType: 'audio/mpeg', sourceUrl: url.href };
  } finally {
    await proxy?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
