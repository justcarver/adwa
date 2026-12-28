import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['server', 'web', 'tests', 'tools'].flatMap(directory =>
  readdirSync(resolve(root, directory), { recursive: true })
    .filter(file => /\.(?:m?js)$/.test(file))
    .map(file => resolve(root, directory, file)));
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log(`Syntax checks passed for ${files.length} JavaScript files.`);
