import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';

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
  } else if (req.url === '/private') {
    res.writeHead(200, { 'cache-control': 'private,max-age=3600' }).end(req.headers.cookie);
  } else {
    res
      .writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end(
        '<base href="/"><style>body{margin:0;display:grid;grid-template-columns:64px 64px}div{height:64px;background:red}div+div{background:blue}</style><div></div><div></div><script type="text/javascript" src="bundle.js"></script>',
      );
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
const native = { skip: !process.env.MW_CDP_SHIM && !process.env.MW_PACKED_PROXY, timeout: 45000 };
// @provenance verifies: rule_mw_pack_renderers_origin_isolation
test('packed slots discard site state and consume shared script bytecode', native, async (t) => {
  const server = createServer(fixture).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const root = resolve(import.meta.dirname, '..');
  const dir = await mkdtemp(root + '/mw-probe-');
  t.after(() => rm(dir, { recursive: true }));
  const manifest = dir + '/manifest';
  await writeFile(manifest, createHash('sha256').update(bundle).digest('hex') + '  bundle.js\n');
  const source = `import {test} from '@playwright/test';
    import assert from 'node:assert/strict';
    import {appendFileSync} from 'node:fs';
    test.use({baseURL:'${baseURL}/prefix/'});
    test.describe('custom',()=>{test.use({viewport:{width:400,height:300}});test('first',async({page})=>{assert.ok(page)})});
    for(let i=0;i<8;i++)test('slot '+i,async({page,context})=>{
      assert.deepEqual(await context.cookies(),[]);
      await page.goto(String(i));
      assert.equal(page.url(),'${baseURL}/prefix/'+i);
      assert.equal(await page.evaluate(()=>f17999()),17999);
      assert.equal(await page.evaluate(()=>globalThis.__MILLWRIGHT_TIMEWARP_INSTALLED__),2);
      assert.equal(await page.evaluate(()=>fetch('http://127.0.0.1:${server.address().port}/private',{mode:'no-cors'}).then(()=>false,()=>true)),true);
      const host=await page.evaluate(()=>location.host);
      appendFileSync('${dir}/hosts',host+'\\n');
      assert.deepEqual(await page.evaluate(${state}),['',0,0,0,0,0]);
      await page.evaluate(n=>document.cookie='slot='+n+'; path=/',i);
      assert.equal(await page.evaluate(()=>fetch('/private').then(r=>r.text())),'slot='+i);
      await page.evaluate(${dirty});
      assert.equal((await context.cookies())[0].domain,'127.0.0.1');
      for (const key of ['route','unroute','addInitScript','exposeFunction','exposeBinding','setExtraHTTPHeaders','setOffline','grantPermissions','setGeolocation','setHTTPCredentials','tracing','storageState','serviceWorkers']) assert.throws(()=>context[key],/packed/i);
      for (const key of ['request','response','console','weberror']) assert.throws(()=>context.on(key,()=>{}),/packed/i);
      await page.screenshot({path:'${dir}/grid.png',clip:{x:0,y:0,width:128,height:64}});
    });`;
  await writeFile(dir + '/case.spec.ts', source);
  const env = {
    ...process.env,
    MW_SUT_ORIGIN: baseURL,
    MW_ASSET_MANIFEST: manifest,
    MW_REQUIRE_CBOR: '1',
    MW_LAZY_PAINT: '1',
    MW_V8_TRACE: dir + '/trace',
    MW_TIMEWARP_FACTOR: '2',
  };
  delete env.MW_NO_LAZY_PAINT;
  await promisify(execFile)(
    process.execPath,
    [
      root + '/src/runner.ts',
      '--workers=1',
      '--pack-renderers',
      '--renderer-limit=2',
      '--reporter=json',
      'case.spec.ts',
    ],
    { cwd: dir, env, timeout: 42000 },
  ).catch((e) => {
    throw Error(e.stdout + e.stderr);
  });
  const hosts = (await readFile(dir + '/hosts', 'utf8')).trim().split('\n');
  assert.equal(new Set(hosts).size, 8);
  const image = PNG.sync.read(await readFile(dir + '/grid.png'));
  assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...image.data.subarray(384, 388)], [0, 0, 255, 255]);
  const trace = JSON.parse(await readFile(dir + '/trace', 'utf8'));
  assert.match(trace.version, /^\d+\.\d+/);
  assert.ok(trace.cbor && trace.lazyPaint && trace.anchors === 2);
  assert.ok(
    trace.events.some(
      (e) =>
        hosts.slice(4).includes(e.host) &&
        e.url.includes('assets.localhost') &&
        e.consumedCacheSize > 0 &&
        e.cacheRejected === false,
    ),
  );
});
