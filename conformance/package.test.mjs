import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { verifyNoEmitOnError } from './compiler-witness.js';

test('package build emits no JavaScript on a type error', verifyNoEmitOnError);

test('packed CLI loads compiled modules once through both CJS and ESM', async t => {
  // Stay below the checkout so the test uses the same Playwright peer as the CLI.
  const temp = mkdtempSync(path.join(import.meta.dirname, 'pack-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = path.resolve(import.meta.dirname, '../packages/millwright');
  const [pack] = JSON.parse(execFileSync('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', temp,
  ], { cwd, encoding: 'utf8' }));
  assert.deepEqual(pack.files.filter(f => f.path.endsWith('.ts') && !f.path.endsWith('.d.ts')), []);
  const root = path.join(temp, 'node_modules/millwright');
  mkdirSync(root, { recursive: true });
  execFileSync('tar', ['-xf', path.join(temp, pack.filename), '--strip-components=1', '-C', root]);
  const require = createRequire(path.join(root, 'package.json'));
  for (const name of ['profiles', 'configLoader', 'localIdentity', 'autotuner', 'upstreamH2', 'upstreamStats']) {
    const api = require(`./src/${name}.js`);
    assert.equal(api, require(`./dist/${name}.js`));
    const esm = await import(pathToFileURL(path.join(root, `src/${name}.js`)));
    for (const key of Object.keys(api)) assert.equal(esm[key], api[key]);
    assert.ok(pack.files.some(f => f.path === `dist/${name}.d.ts`));
  }
  execFileSync(process.execPath, [require('./package.json').bin.millwright, '--help'], { cwd: root });
});
