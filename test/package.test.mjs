import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { VERSION } from '../dist/esm/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8' });
let project;

before(() => {
  project = mkdtempSync(join(tmpdir(), 'kantesti-package-'));
  const pack = ['pack', '--ignore-scripts', '--json', '--pack-destination', project];
  const [{ filename }] = JSON.parse(run('npm', pack, root));
  writeFileSync(join(project, 'package.json'), '{ "private": true }');
  run('npm', ['install', '--offline', '--no-audit', '--no-fund', `./${filename}`], project);
});
after(() => rmSync(project, { recursive: true, force: true }));

/** Uses the package and sends one request to a local server. */
const CHECK = `
  const { createServer } = http;
  if (Default !== Kantesti || LANGUAGES.de !== 'German') throw new Error();
  const server = createServer((_, response) => response.end('{"status":"success"}'));
  server.listen(0, '127.0.0.1', async () => {
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const file = await fileFromPath('package.json');
    const report = await new Kantesti({ apiKey: 'kt_test', baseURL }).bloodTests.analyze({ file });
    console.log(file.name, report.status);
    server.close();
    server.closeAllConnections?.();
  });
`;

test('ESM import', () => {
  const code = `
    import http from 'node:http';
    import Default, { Kantesti, LANGUAGES, fileFromPath } from 'kantesti';
    ${CHECK}`;
  writeFileSync(join(project, 'esm.mjs'), code);
  assert.equal(run(process.execPath, ['esm.mjs'], project), 'package.json success\n');
});

test('CommonJS require', () => {
  const code = `
    const http = require('node:http');
    const { default: Default, Kantesti, LANGUAGES, fileFromPath } = require('kantesti');
    ${CHECK}`;
  writeFileSync(join(project, 'cjs.cjs'), code);
  assert.equal(run(process.execPath, ['cjs.cjs'], project), 'package.json success\n');
});

test('version and dependencies', () => {
  assert.equal(VERSION, manifest.version);
  assert.equal(manifest.dependencies, undefined);
});
