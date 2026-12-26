import fs from 'node:fs';
import http from 'node:http';
import { test, expect } from '@playwright/test';

// Phase 3A Witness: Zero-Fork Single-Renderer Multi-Test Packing (--pack-renderers).
// Runs 8 concurrent tests in parallel packed into <= 2 Chromium Renderer OS processes,
// verifying transparent URL/redirect/Host/Origin parity, wildcard Set-Cookie stripping,
// per-test context.route()/pages()/cookies()/storage isolation, and canonical asset caching.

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

// Single shared HTTP server hosted in this virtual-worker Node process (shared via globalThis)
async function getSharedTestServer() {
  if (!globalThis.__MW_PACK_WITNESS_SRV__) {
    globalThis.__MW_PACK_WITNESS_SRV__ = (async () => {
      let assetFetches = 0;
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
        if (u.pathname === '/redirect') {
          const id = u.searchParams.get('id') || 'x';
          const realHost = req.headers.host;
          res.writeHead(302, {
            'Location': `http://${realHost}/app?id=${id}`,
            // Deliberately emit a wildcard Domain attribute to verify proxy strips it
            'Set-Cookie': `srv_cookie=val_${id}; Domain=.mw.localhost; Path=/`,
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
      return { srv, port, baseUrl: `http://127.0.0.1:${port}`, getAssetFetches: () => assetFetches };
    })();
  }
  return await globalThis.__MW_PACK_WITNESS_SRV__;
}

test.describe.configure({ mode: 'parallel' });

// @provenance verification: rule_mw_pack_renderers_origin_isolation (examples)
for (let i = 0; i < 16; i++) {
  test(`packed-slot-${i}: isolated origin, cookies, storage, routes, and <= 2 renderers`, async ({ context, page }) => {
    const { baseUrl, port, getAssetFetches } = await getSharedTestServer();
    expect(context.__bwPackedSession).toBeTruthy();

    // Navigate via 302 redirect that sets a wildcard Domain=.mw.localhost cookie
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

    // Verify server saw real Host/Origin + ONLY this worker's cookie, and storage is 100% intact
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
    expect(state.echo.host).toBe(`127.0.0.1:${port}`);
    expect(state.echo.origin).toBe(baseUrl);
    expect(state.echo.cookie).toBe(`srv_cookie=val_${i}; client_c=c_${i}`);
    // Canonicalized --asset-cache deduplicates /shared.js across all 16 synthetic origins
    // (Wave 1's 8 simultaneous authenticated requests prime the cache; Wave 2's 8 brand-new
    // synthetic origins hit the canonical cache with zero additional origin fetches).
    expect(getAssetFetches()).toBeLessThanOrEqual(8);
  });
}
