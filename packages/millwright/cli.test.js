import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// @provenance verification: examples
// @provenance rule: rule_mw_proxy_opt_in
test('a Playwright baseURL alone never starts the asset proxy', t => {
  const { cwd, env, invoke } = fixture(t);
  for (const key of ['CHROME_BIN', 'MW_ASSET_CACHE', 'MW_ASSET_PROXY', 'MW_PROXY_BINARY', 'MW_NO_ASSET_CACHE', 'MW_PACK_RENDERERS']) delete env[key];
  const calls = join(cwd, 'proxy-calls');
  writeFileSync(join(cwd, 'mw-asset-proxy'), '#!/bin/sh\necho "$@" >> proxy-calls\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(cwd, 'playwright.config.mjs'), `export default {use:{baseURL:'https://example.test'}};`);
  writeFileSync(join(cwd, 'network.spec.mjs'), `import {test,expect} from '@playwright/test';
    import {createServer} from 'node:http';
    import {createHash} from 'node:crypto';
    import {once} from 'node:events';
    test('websocket',async ({page,baseURL})=>{
      expect(baseURL).toBe('https://example.test');
      const server = createServer();
      server.on('upgrade', (request, socket) => {
        const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.end(['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade',
          'Sec-WebSocket-Accept: ' + accept,'',''].join('\\r\\n'));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const opened = await page.evaluate(port => new Promise(resolve => {
          const socket = new WebSocket('ws://127.0.0.1:' + port);
          socket.onopen = () => resolve(true);
          socket.onerror = () => resolve(false);
        }), server.address().port);
        expect(opened).toBe(true);
      } finally {
        server.close();
      }
    });`);
  const ordinary = invoke('test');
  assert.equal(ordinary.status, 0, ordinary.stderr + ordinary.stdout);
  assert.equal(existsSync(calls), false);
  const caching = invoke('test', '--asset-cache');
  assert.equal(caching.status, 1, caching.stderr + caching.stdout);
  assert.match(caching.stderr + caching.stdout, /Proxy exited/);
  assert.equal(readFileSync(calls, 'utf8').trim(), '--asset-cache --sut-origin=https://example.test');
  env.MW_SUT_ORIGIN = 'https://explicit.test';
  assert.equal(invoke('test').status, 1);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').at(-1), '--asset-cache --sut-origin=https://explicit.test');
});
