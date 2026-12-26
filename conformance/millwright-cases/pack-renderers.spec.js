import fs from 'node:fs';
import http from 'node:http';
import { test, expect } from '@playwright/test';

// Phase 3A Witness: Zero-Fork Single-Renderer Multi-Test Packing (--pack-renderers)
// with the explicit declarative SyntheticOriginRouter contract.
//
// Verifies across 16 parallel tests / 8 workers packed into <= 2 Chromium Renderer OS processes:
// 1. Explicit 'passthrough' mode (default): preserves `Host: t<slot>-o<idx>.localhost:<port>`
//    end-to-end, strips wildcard Set-Cookie Domain attributes, keeps storage/cookies/routes/pages
//    100% isolated, and shares immutable assets when --pack-host-invariant-assets is declared.
// 2. 1-to-1 per-origin alias bijection: two distinct hostnames on the SAME port (`127.0.0.1:<port>`
//    and `localhost:<port>`) receive distinct aliases (`t<slot>-o0` vs `t<slot>-o1`) with isolated storage.
// 3. Zero silent 403 retry: a genuine HTTP 403 response hits upstream exactly once and does not
//    mutate routing mode.

function countChildRenderers(rootPid) {
  const pids = fs.readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(Number);
  const children = new Map();
  for (const p of pids) {
    try {
      const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(p);
    } catch {}
  }
  const q = [rootPid];
  const seen = new Set(q);
  let renderers = 0;
  while (q.length) {
    const cur = q.shift();
    for (const c of children.get(cur) || []) if (!seen.has(c)) { seen.add(c); q.push(c); }
    try {
      const cmd = fs.readFileSync(`/proc/${cur}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes('type=renderer')) renderers++;
    } catch {}
  }
  return renderers;
}

async function getSharedTestServer() {
  if (!globalThis.__MW_PACK_WITNESS_SRV__) {
    globalThis.__MW_PACK_WITNESS_SRV__ = (async () => {
      let assetFetches = 0;
      let forbiddenHits = 0;
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
        if (u.pathname === '/shared.js') {
          assetFetches++;
          res.writeHead(200, {
            'Content-Type': 'application/javascript',
            'Cache-Control': 'public, max-age=31536000, immutable',
          });
          res.end('window.__sharedAssetLoaded = true;');
          return;
        }
        if (u.pathname === '/admin-forbidden') {
          forbiddenHits++;
          res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'forbidden', hits: forbiddenHits, host: req.headers.host }));
          return;
        }
        if (u.pathname === '/redirect') {
          const id = u.searchParams.get('id') || 'x';
          const reqHost = req.headers.host;
          res.writeHead(302, {
            'Location': `http://${reqHost}/app?id=${id}`,
            // Deliberately emit a wildcard Domain attribute to verify proxy strips it
            'Set-Cookie': `srv_cookie=val_${id}; Domain=.localhost; Path=/`,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        if (u.pathname === '/api/echo') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            host: req.headers.host || '',
            origin: req.headers.origin || '',
            cookie: req.headers.cookie || '',
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><html><body><div id="ok">ready</div><script src="/shared.js"></script></body></html>');
      });
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      srv.unref();
      const port = srv.address().port;
      return {
        srv,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        getAssetFetches: () => assetFetches,
        getForbiddenHits: () => forbiddenHits,
      };
    })();
  }
  return await globalThis.__MW_PACK_WITNESS_SRV__;
}

test.describe.configure({ mode: 'parallel' });

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
for (let i = 0; i < 16; i++) {
  test(`packed-slot-${i}: isolated origin, cookies, storage, routes, and <= 2 renderers`, async ({ context, page }) => {
    const { baseUrl, port, getAssetFetches } = await getSharedTestServer();
    expect(context.__bwPackedSession).toBeTruthy();

    // Navigate via 302 redirect that sets a wildcard Domain=.localhost cookie
    await page.goto(`${baseUrl}/redirect?id=${i}`, { waitUntil: 'load' });

    // Per-test context.route() must stay isolated strictly to this worker's page
    await context.route('**/mocked', route => route.fulfill({ status: 200, body: `mock-${i}` }));

    // Transparent URL parity: page.url() and toHaveURL() both report the real 127.0.0.1 URL
    expect(page.url()).toBe(`${baseUrl}/app?id=${i}`);
    await expect(page).toHaveURL(`${baseUrl}/app?id=${i}`);
    await expect(page.locator('#ok')).toHaveText('ready');

    // context.pages() must expose ONLY this test's page, never sibling workers' pages
    expect(context.pages().length).toBe(1);

    // Dirty every client-side storage layer + globals, then hold briefly so all 8 overlap
    await page.evaluate(async (id) => {
      document.cookie = `client_c=c_${id}; path=/`;
      localStorage.setItem('k', `ls_${id}`);
      sessionStorage.setItem('k', `ss_${id}`);
      window.__globalTag = `g_${id}`;
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('mw_pack_idb', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(`idb_${id}`, 'k');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
      const cache = await caches.open('mw_pack_cache');
      await cache.put('/item', new Response(`cache_${id}`));
    }, i);

    await page.waitForTimeout(250);

    // Verify hard OS Renderer process limit (<= 2 renderers hosting all 8 concurrent tests!)
    const rendererCount = countChildRenderers(process.pid);
    expect(rendererCount).toBeGreaterThanOrEqual(1);
    expect(rendererCount).toBeLessThanOrEqual(2);

    // Verify server saw matching Host/Origin + ONLY this worker's cookie, and storage is 100% intact
    const state = await page.evaluate(async () => {
      const echo = await (await fetch('/api/echo', { method: 'POST' })).json();
      const mocked = await (await fetch('/mocked')).text();
      const idbVal = await new Promise((resolve) => {
        const req = indexedDB.open('mw_pack_idb', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readonly');
          const g = tx.objectStore('kv').get('k');
          g.onsuccess = () => { db.close(); resolve(g.result); };
        };
      });
      const c = await caches.open('mw_pack_cache');
      const cacheVal = await (await c.match('/item')).text();
      return {
        sharedLoaded: window.__sharedAssetLoaded,
        globalTag: window.__globalTag,
        ls: localStorage.getItem('k'),
        ss: sessionStorage.getItem('k'),
        idbVal,
        cacheVal,
        mocked,
        echo,
      };
    });

    expect(state.sharedLoaded).toBe(true);
    expect(state.globalTag).toBe(`g_${i}`);
    expect(state.ls).toBe(`ls_${i}`);
    expect(state.ss).toBe(`ss_${i}`);
    expect(state.idbVal).toBe(`idb_${i}`);
    expect(state.cacheVal).toBe(`cache_${i}`);
    expect(state.mocked).toBe(`mock-${i}`);
    // Explicit passthrough mode preserves 1-to-1 per-origin synthetic Host & Origin end-to-end
    expect(state.echo.host).toMatch(new RegExp(`^t\\d+-o\\d+\\.localhost:${port}$`));
    expect(state.echo.origin).toBe(`http://${state.echo.host}`);
    expect(state.echo.cookie).toBe(`srv_cookie=val_${i}; client_c=c_${i}`);
    // With --pack-host-invariant-assets declared, --asset-cache deduplicates /shared.js across slots
    expect(getAssetFetches()).toBeLessThanOrEqual(8);
  });
}

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_routing
test('packed-multi-origin-and-403-fidelity: distinct same-port aliases and zero silent 403 retry', async ({ context, page }) => {
  const { port, getForbiddenHits } = await getSharedTestServer();
  expect(context.__bwPackedSession).toBeTruthy();

  // Origin A: 127.0.0.1:<port>
  await page.goto(`http://127.0.0.1:${port}/app`, { waitUntil: 'load' });
  const originA = await page.evaluate(async () => {
    localStorage.setItem('which', 'origin-A');
    const echo = await (await fetch('/api/echo')).json();
    const res = await fetch('/admin-forbidden');
    const body = await res.json();
    return { host: echo.host, status: res.status, body };
  });

  // Genuine 403 must reach upstream EXACTLY once (never silently retried or mutated to rewrite mode)
  expect(originA.status).toBe(403);
  expect(originA.body.error).toBe('forbidden');
  expect(getForbiddenHits()).toBe(1);
  expect(originA.host).toMatch(new RegExp(`^t\\d+-o0\\.localhost:${port}$`));

  // Origin B: localhost:<port> (different hostname on the EXACT SAME port)
  await page.goto(`http://localhost:${port}/app`, { waitUntil: 'load' });
  const originB = await page.evaluate(async () => {
    const existing = localStorage.getItem('which');
    localStorage.setItem('which', 'origin-B');
    const echo = await (await fetch('/api/echo')).json();
    return { existing, host: echo.host };
  });

  // Must get a distinct alias (t<slot>-o1) and MUST NOT see Origin A's localStorage!
  expect(originB.existing).toBeNull();
  expect(originB.host).toMatch(new RegExp(`^t\\d+-o1\\.localhost:${port}$`));
  expect(originB.host).not.toBe(originA.host);
});
