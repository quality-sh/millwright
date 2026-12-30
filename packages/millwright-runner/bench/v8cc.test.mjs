import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { MessageChannel } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';

const bundle = Array.from({ length: 18000 }, (_, i) => `function f${i}(){return ${i}}`).join('\n');
function fixture(req, res) {
  if (req.url === '/bundle.js') {
    res
      .writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'public,max-age=3600,immutable',
      })
      .end(bundle);
  } else if (req.url === '/sw.js') {
    res
      .writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' })
      .end('self.skipWaiting()');
  } else {
    res
      .writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end('<base href="/"><script type="text/javascript" src="bundle.js"></script>');
  }
}
async function dirty() {
  document.cookie = 'dirty=1; path=/';
  localStorage.dirty = sessionStorage.dirty = '1';
  await caches.open('dirty');
  await new Promise((resolve, reject) => {
    const request = indexedDB.open('dirty');
    request.onerror = reject;
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
}
async function state() {
  return [
    document.cookie,
    localStorage.length,
    sessionStorage.length,
    (await indexedDB.databases()).length,
    (await caches.keys()).length,
    (await navigator.serviceWorker.getRegistrations()).length,
  ];
}
// @provenance verifies: rule_mw_pack_renderers_origin_isolation
test('packed slots discard site state and consume shared script bytecode', { timeout: 45000 }, async (t) => {
  const server = createServer(fixture).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  process.env.MW_SUT_ORIGIN = baseURL;
  const dir = await mkdtemp(tmpdir() + '/mw-manifest-');
  t.after(() => rm(dir, { recursive: true }));
  process.env.MW_ASSET_MANIFEST = dir + '/manifest';
  await writeFile(
    process.env.MW_ASSET_MANIFEST,
    createHash('sha256').update(bundle).digest('hex') + '  bundle.js\n',
  );
  process.env.MW_PACK_RENDERERS = '1';
  process.argv.push('--renderer-limit=2');
  const { Supervisor } = await import('../src/engine.ts');
  const { packedContext } = await import('../src/packed.ts');
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const { port1, port2 } = new MessageChannel();
  const ready = once(port1, 'message');
  await supervisor.serve({ port: port2, key: 'probe', options: {} });
  const [{ endpoint, origins, error }] = await ready;
  port1.close();
  if (error) throw error;
  const browser = await chromium.connect(endpoint);
  assert.equal(browser.version(), '151.0.7922.34');
  const session = await browser.newBrowserCDPSession();
  const events = [];
  session.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  await session.send('Tracing.start', { categories: 'v8,disabled-by-default-v8.compile,devtools.timeline' });
  const sibling = await packedContext(browser, { baseURL }, origins[10]);
  await sibling.addCookies([{ name: 'other', value: 'ok', url: baseURL }]);
  for (let i = 0; i < 8; i++) {
    const context = await packedContext(browser, { baseURL }, origins[i < 4 ? i % 2 : i]);
    assert.deepEqual(await context.cookies(), []);
    const page = await context.newPage();
    await page.goto('/' + i);
    assert.equal(await page.evaluate(() => f17999()), 17999);
    assert.deepEqual(await page.evaluate(state), ['', 0, 0, 0, 0, 0]);
    if (i < 2) await page.evaluate(dirty);
    await delay(300);
    await context.close();
  }
  assert.equal((await sibling.cookies())[0].value, 'ok');
  await sibling.close();
  const done = once(session, 'Tracing.tracingComplete');
  await session.send('Tracing.end');
  await done;
  const scripts = events.filter(
    (e) =>
      /^(V8\.CompileCode|v8\.compile)$/.test(e.name) && JSON.stringify(e.args).includes('assets.localhost'),
  );
  console.log(JSON.stringify(scripts.map(({ name, pid, args }) => ({ name, pid, ...args.data }))));
  assert.ok(scripts.some((e) => e.args.data?.consumedCacheSize > 0 && e.args.data.cacheRejected === false));
  assert.equal(
    (await session.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page').length,
    2,
  );
});
