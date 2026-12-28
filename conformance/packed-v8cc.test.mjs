import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import playwright from 'playwright';
import { sharedBrowserPool } from '../packages/millwright/src/asyncContext.js';
import { PackedRendererPool } from '../packages/millwright/src/packedRendererPool.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

// @provenance verifies: rule_mw_pack_renderers_origin_isolation
// @provenance verification: examples
// @provenance rule: rule_mw_packed_profile
test('packed concurrent waves retain renderer processes and consume classic and module bytecode', async t => {
  Object.assign(process.env, {
    MILLWRIGHT_PACK_RENDERERS: '1', MILLWRIGHT_PACK_ORIGIN_MODE: 'rewrite',
    MILLWRIGHT_ASSET_CACHE: '1', MILLWRIGHT_PACK_V8CC: '1', MILLWRIGHT_RENDERER_LIMIT: '8',
    MILLWRIGHT_PACK_ZERO_CHURN: '1',
  });
  const source = Array.from({ length: 4000 }, (_, i) => `function f${i}(x){return x+${i}}`).join('\n');
  const chunk = '/public/build/123.aabbccddeeff11223344.js';
  const runtimeSource = `
      window.runtime=document.currentScript.src;
      const d=document.createElement('script'),a='${chunk}';d.setAttribute("data-webpack","test"),d.src=a;document.head.append(d)`;
  process.env.MILLWRIGHT_PACK_LOADER_SHA256 = createHash('sha256').update(runtimeSource).digest('hex');
  const cert = process.env.PACKED_TLS_FIXTURE;
  const server = cert ? https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(cert + '.key') }) : http.createServer();
  server.on('request', (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<head><script type="module" crossorigin src="/assets/main-12345678.js"></script>
        <script src="/public/build/runtime.0123456789abcdef1234.js"></script></head>`);
    }
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=600, immutable' });
    if (req.url === chunk) return res.end(source + '\nwindow.chunk=f3999(2)');
    if (req.url.startsWith('/public/build/')) return res.end(runtimeSource);
    res.end(source + '\nwindow.moduleResult=f3999(1)');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = `${cert ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
  const pool = new PackedRendererPool();
  t.after(async () => {
    delete process.env.MILLWRIGHT_PACK_ZERO_CHURN;
    delete process.env.MILLWRIGHT_PACK_LOADER_SHA256;
    await pool.closeAll();
    await sharedBrowserPool.closeAll();
    server.close();
  });
  const { userAgent, deviceScaleFactor, viewport } = playwright.devices['Desktop Chrome'];
  const device = { userAgent, deviceScaleFactor, viewport };
  const browser = await sharedBrowserPool.acquire(playwright, 'chromium', 0, {}, viewport, device);
  const root = await browser.newBrowserCDPSession();
  const events = [];
  root.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  await root.send('Tracing.start', { categories: 'v8,v8.compile,disabled-by-default-v8.compile,devtools.timeline' });
  const origins = new Set();
  const width = Number(process.env.PROBE_WIDTH || 16);
  for (let wave = 0; wave < 2; wave++) {
    await Promise.all(Array.from({ length: width }, async (_, i) => {
      const ctx = await pool.acquire(browser, 'chromium', { baseURL, ...device }, false, false, { file: 'wave', title: String(i) });
      const page = await ctx.newPage();
      assert.equal(browser.contexts().length, 1, 'Desktop Chrome must use the persistent profile');
      await page.goto('/');
      const [origin, runtime, loaded, result] = await page.evaluate(() =>
        [location.origin, window.runtime, window.chunk, window.moduleResult]);
      origins.add(origin);
      assert.equal(new URL(runtime).origin, origin);
      assert.equal(loaded, 4001);
      assert.equal(result, 4000);
      await ctx.close();
    }));
  }
  const done = once(root, 'Tracing.tracingComplete');
  await root.send('Tracing.end');
  await done;
  if (process.env.PROBE_TRACE) fs.writeFileSync(process.env.PROBE_TRACE, JSON.stringify(events));
  const loads = events.filter(e => ['v8.compileModule', 'v8.compile'].includes(e.name) && e.args.data?.url?.includes('.js'));
  const pids = new Set(loads.map(e => e.pid));
  const consumed = loads.filter(e => e.args.data.consumedCacheSize);
  console.log({ pids: pids.size, loads: loads.length, consumed: consumed.length,
    sharedLoads: loads.filter(e => new URL(e.args.data.url).hostname.startsWith('assets-')).length,
    cacheWrites: events.filter(e => e.args?.data?.producedCacheSize).length,
    preParseMs: events.filter(e => e.name === 'V8.PreParse').reduce((n,e) => n + (e.tdur || 0), 0) / 1000 });
  assert.equal(origins.size, width * 2);
  assert.ok(pids.size <= 8);
  assert.ok(consumed.length >= width * 3, 'most large scripts must deserialize');
  assert.ok(consumed.some(e => e.args.data.url.endsWith(chunk)));
  assert.ok(consumed.some(e => e.name === 'v8.compileModule'));
});

// @provenance rule: rule_mw_pack_renderers_origin_isolation
// @provenance verification: examples
// @provenance rule: rule_mw_packed_modules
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
