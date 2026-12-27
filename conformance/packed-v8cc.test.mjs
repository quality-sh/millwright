import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import playwright from 'playwright';
import { sharedBrowserPool } from '../packages/millwright/src/asyncContext.js';
import { PackedRendererPool } from '../packages/millwright/src/packedRendererPool.js';

// @provenance rule: rule_mw_pack_renderers_origin_isolation
test('packed immutable ESM cache preserves worker origin, mutable scripts and canvas output', async t => {
  Object.assign(process.env, {
    MILLWRIGHT_PACK_RENDERERS: '1', MILLWRIGHT_PACK_ORIGIN_MODE: 'rewrite',
    MILLWRIGHT_ASSET_CACHE: '1', MILLWRIGHT_PACK_V8CC: '1', MILLWRIGHT_RENDERER_LIMIT: '8',
  });
  let version = 'A';
  const source = Array.from({ length: 2500 }, (_, i) => `export function f${i}(x){return x+${i}}`).join('\n');
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<head><script src="/mutable.js"></script>
        <script type="module" crossorigin src="/assets/main-12345678.js"></script></head>`);
    }
    res.setHeader('Content-Type', 'text/javascript');
    res.setHeader('Cache-Control', 'public, max-age=600');
    if (req.url === '/mutable.js') return res.end(`window.version="${version}"`);
    if (req.url === '/assets/worker.js') return res.end('postMessage(location.origin)');
    res.setHeader('Cache-Control', 'public, max-age=600, immutable');
    if (req.url === '/assets/main-12345678.js')
      return res.end(`${source}\nwindow.result=import('./factory-abcdef12.js').then(m=>m.start())`);
    if (req.url === '/assets/factory-abcdef12.js')
      return res.end(`export function start(){return new Promise(resolve=>{
        const worker=new Worker(new URL('./worker.js', import.meta.url));
        worker.onmessage=e=>{resolve(e.data);worker.terminate()};
      })}`);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const pool = new PackedRendererPool();
  t.after(async () => {
    await pool.closeAll();
    await sharedBrowserPool.closeAll();
    server.close();
  });
  const canvas = () => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl');
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const bytes = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    return { pixel: [...bytes], png: c.toDataURL() };
  };
  const stock = await playwright.chromium.launch();
  const reference = await (await stock.newPage()).evaluate(canvas);
  await stock.close();
  assert.deepEqual(reference.pixel, [255, 0, 0, 255]);
  const browser = await sharedBrowserPool.acquire(playwright, 'chromium', 0, {});
  const root = await browser.newBrowserCDPSession();
  const events = [];
  root.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  await root.send('Tracing.start', { categories: 'v8,v8.compile,disabled-by-default-v8.compile,devtools.timeline' });
  const origins = new Set();
  for (let i = 0; i < 5; i++) {
    if (i === 2) version = 'B';
    const ctx = await pool.acquire(browser, 'chromium', { baseURL }, false, false, { file: 'cache', title: String(i) });
    const page = await ctx.newPage();
    await page.goto('/');
    const state = await page.evaluate(async () => ({
      origin: location.origin, worker: await window.result, version: window.version,
      asset: new URL(document.querySelector('script[type=module]').src).origin,
    }));
    origins.add(state.origin);
    assert.equal(state.worker, state.origin);
    assert.equal(state.version, version);
    assert.deepEqual(await page.evaluate(canvas), reference);
    if (i) assert.notEqual(state.asset, state.origin);
    await page.waitForTimeout(150);
  }
  assert.equal(origins.size, 5);
  const done = once(root, 'Tracing.tracingComplete');
  await root.send('Tracing.end');
  await done;
  assert.ok(events.some(e => e.name === 'V8.CompileDeserialize'));
  assert.ok(events.some(e => e.name === 'v8.compileModule' && e.args.data?.consumedCacheSize && e.args.data.url.includes('main-12345678.js')));
});
