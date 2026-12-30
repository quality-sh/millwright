import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MW_BIN: cwd };
  for (const key of ['MILLWRIGHT_SCHED', 'MW_SUT_ORIGIN', 'MW_CDP_SHIM']) delete env[key];
  function invoke(...args) {
    return spawnSync(process.execPath, [join(import.meta.dirname, 'bin/millwright.mjs'), ...args],
      { cwd, env, timeout: 15000, encoding: 'utf8' });
  }
  return { cwd, env, invoke };
}

test('native command help and signal status belong to the child', t => {
  const { cwd, invoke } = fixture(t);
  for (const bin of ['millwright-sched', 'mw-daemon']) {
    writeFileSync(join(cwd, bin), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  }
  assert.equal(invoke('coord', '--help').stdout.trim(), 'serve --help');
  assert.equal(invoke('daemon', '--help').stdout.trim(), '--help');
  writeFileSync(join(cwd, 'mw-daemon'), '#!/bin/sh\nkill -HUP $$\n');
  assert.equal(invoke('daemon').status, 129);
  assert.match(invoke('-h').stdout, /--pack-renderers/);
  assert.match(invoke('--version').stdout, /^\d+\.\d+\.\d+/);
});

test('passthrough honors the separator and strips tuning only before it', t => {
  const { invoke } = fixture(t);
  for (const command of ['show-report', 'merge-reports']) {
    const result = invoke(command, '--help');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(command));
  }
  const result = invoke('test', '--worker-isolation=process', '--adaptive', '--fast-headless', '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /--pack-renderers/);
  assert.doesNotMatch(invoke('test', '--', '--help').stdout, /--pack-renderers/);
});

test('the runner receives the coordinator prefix, user cache and only pre-separator options', t => {
  const { cwd, env, invoke } = fixture(t);
  env.MW_ASSET_PROXY = process.execPath;
  env.MW_PROXY_BINARY = process.execPath;
  env.PLAYWRIGHT_BROWSERS_PATH = cwd;
  writeFileSync(join(cwd, '--adaptive.spec.mjs'), `import {test} from '@playwright/test';test('one',()=>{});`);
  writeFileSync(join(cwd, 'playwright.config.mjs'), `import assert from 'node:assert/strict';
    const e=process.env;
    assert.equal(e.MILLWRIGHT_COORDINATOR_URL,'https://example.org/team/api');
    assert.equal(e.MW_ASSET_PROXY,undefined);
    assert.equal(e.MW_PROXY_BINARY,undefined);
    assert.equal(e.MW_CDP_SHIM,undefined);
    assert.equal(e.PLAYWRIGHT_BROWSERS_PATH,process.cwd());
    export default {};`);
  const result = invoke('test', '--coordinator', 'https://example.org/team/api', '--list', '--headed', '--no-asset-cache', '--', '--adaptive');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Total: 1 test/);
});
