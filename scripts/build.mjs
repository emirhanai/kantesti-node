import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = createRequire(import.meta.url).resolve('typescript/package.json');
const tsc = join(dirname(manifest), 'bin', 'tsc');
const run = (...args) =>
  execFileSync(process.execPath, [tsc, '-p', root, ...args], { stdio: 'inherit' });

rmSync(join(root, 'dist'), { recursive: true, force: true });
run();
run('--module', 'CommonJS', '--moduleResolution', 'Bundler', '--outDir', join(root, 'dist/cjs'));
writeFileSync(join(root, 'dist/cjs/package.json'), '{ "type": "commonjs" }\n');
