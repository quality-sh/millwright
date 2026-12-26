import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

test('the benchmark host serves SPA routes without executing fallback HTML as a missing script', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-static-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const html = '<script src="/missing.js"></script><script src="/main.js"></script>';
  await fs.writeFile(path.join(root, 'index.html'), html);
  await fs.writeFile(path.join(root, 'main.js'), 'document.title = "Loaded"');
  const workflow = await fs.readFile(new URL('../.github/workflows/oss-two-runner-bench.yml', import.meta.url), 'utf8');
  const source = workflow.split("cat <<'EOF' > /tmp/mw-static-server.mjs\n")[1].split('\n          EOF')[0];
  const host = spawn(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, STATIC_DIR: root, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => host.kill());
  const [message] = await once(host.stdout, 'data');
  const origin = message.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const statuses = new Map();
  page.on('response', r => statuses.set(new URL(r.url()).pathname, r.status()));
  await page.goto(`${origin}/nested/route`);
  assert.equal(await page.title(), 'Loaded');
  assert.deepEqual(errors, []);
  assert.equal(statuses.get('/missing.js'), 404);
  assert.equal((await fetch(`${origin}/missing.json`)).status, 404);
  assert.equal((await (await fetch(`${origin}/__mw_stats`)).json()).assetRequests, 1);
});
