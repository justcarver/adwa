import { createApp } from './app.js';

function booleanEnv(name) {
  const value = process.env[name];
  if (value !== undefined && !['true', 'false'].includes(value)) throw new Error(`${name} must be true or false.`);
  return value === 'true';
}

try {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
  const host = process.env.HOST || '0.0.0.0';
  const quota = process.env.ADWA_MEDIA_QUOTA_MIB ?? '0';
  if (!/^\d+$/.test(quota)) throw new Error('ADWA_MEDIA_QUOTA_MIB must be a nonnegative integer.');
  const app = createApp({
    mediaQuotaBytes: Number(quota) * 1024 * 1024,
    requireSetupCode: true,
    dataDir: process.env.ADWA_DATA_DIR || './data',
    allowSignup: booleanEnv('ADWA_ALLOW_SIGNUP'),
    secureCookies: booleanEnv('ADWA_SECURE_COOKIES'),
  });
  app.server.on('error', async error => {
    console.error(`ADWA could not start: ${error.message}`);
    await app.close();
    process.exitCode = 1;
  });
  app.server.listen(port, host, () => console.log(`ADWA is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const timeout = setTimeout(() => { console.error('ADWA shutdown timed out.'); process.exit(1); }, 10000);
    timeout.unref();
    try { await app.close(); } catch (error) { console.error(`ADWA shutdown failed: ${error.message}`); process.exitCode = 1; }
    finally { clearTimeout(timeout); }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  console.error(`ADWA could not start: ${error.message}`);
  process.exitCode = 1;
}
