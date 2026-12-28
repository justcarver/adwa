import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateVideoUrl, preparePublicVideo, runVideoTool } from '../server/video.js';

test('video sources must be HTTPS public links on supported platforms', () => {
  assert.equal(validateVideoUrl('https://www.youtube.com/watch?v=example').hostname, 'www.youtube.com');
  for (const url of ['https://youtube.com.evil.example/watch', 'file:///etc/passwd', '--exec=bad', 'http://youtu.be/example',
    'https://127.0.0.1/video', 'https://example.com/clip.mp4', 'https://youtube.com:8443/watch']) {
    assert.throws(() => validateVideoUrl(url), { status: 400 });
  }
});

test('video tools use bounded argument arrays and clean temporary files after success/failure', async () => {
  let directory;
  let proxyClosed = 0;
  const calls = [];
  const options = {
    resolveTarget: async () => {},
    openProxy: async () => ({ url: 'http://127.0.0.1:12345', close: async () => { proxyClosed++; } }),
    runTool: async (command, args, settings) => {
      directory = settings.cwd;
      calls.push({ command, args, settings });
      if (command === 'yt-dlp') await writeFile(join(directory, 'source.m4a'), Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypM4A ')]));
      else await writeFile(join(directory, 'audio.mp3'), Buffer.from('audio fixture'));
    },
  };
  const result = await preparePublicVideo('https://youtu.be/example', options);
  assert.equal(result.sourceUrl, 'https://youtu.be/example');
  assert.equal(result.audio.toString(), 'audio fixture');
  assert.equal(proxyClosed, 1);
  assert.deepEqual(calls.map(call => call.command), ['yt-dlp', 'ffmpeg']);
  assert.ok(calls[0].args.includes('--ignore-config'));
  assert.ok(calls[0].args.includes('--no-remote-components'));
  assert.ok(calls[0].args.includes('native'));
  assert.deepEqual(calls[0].args.slice(-2), ['--', 'https://youtu.be/example']);
  assert.equal(calls[1].args[calls[1].args.indexOf('-protocol_whitelist') + 1], 'file,pipe');
  await assert.rejects(access(directory));
  await assert.rejects(preparePublicVideo('https://youtu.be/example', {
    ...options, runTool: async (_command, _args, settings) => { directory = settings.cwd; throw new Error('fixture failed'); },
  }));
  await assert.rejects(access(directory));
  assert.equal(proxyClosed, 2);
});

test('real ffmpeg produces bounded transcription audio from a local clip', async t => {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) return t.skip('ffmpeg is not installed');
  const result = await preparePublicVideo('https://youtu.be/example', {
    resolveTarget: async () => {},
    openProxy: async () => ({ url: 'http://127.0.0.1:12345', close: async () => {} }),
    runTool: async (command, args, options) => {
      if (command === 'yt-dlp') {
        await runVideoTool('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', join(options.cwd, 'source.wav')], options);
      } else await runVideoTool(command, args, options);
    },
  });
  assert.ok(result.audio.length > 100);
  assert.ok(result.audio.length < 4194304);
  assert.equal(result.contentType, 'audio/mpeg');
});
