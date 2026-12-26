import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, expect } from '@playwright/test';

// @provenance verification: examples
// @provenance rule: rule_mw_chromium_shared_v8_cache
test.describe.serial('Zero-fork --v8-code-cache slot reuse and strict isolation', () => {
  let server;
  let baseUrl;
  let sharedUserDataDir = null;

  test.beforeAll(async () => {
    // Generate a real executable JS bundle large enough to trigger V8 GeneratedCodeCache
    let js = 'window.__mwBundleSum = 0;\n';
    for (let i = 0; i < 4000; i++) {
      js += `function f${i}(a,b){let s=a+b+${i};for(let k=0;k<3;k++){s=(s*31+k)%9973;}return s;} window.__mwBundleSum += f${i}(${i % 7},${i % 11});\n`;
    }
    const fixedDate = 'Sat, 26 Dec 2026 00:00:00 GMT';
    server = http.createServer((req, res) => {
      if (req.url === '/bundle.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Date': fixedDate,
          'Last-Modified': fixedDate,
        });
        res.end(js);
        return;
      }
      if (req.url === '/intercepted') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('from-origin');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><html><body><div id="status">ok</div><script src="/bundle.js"></script></body></html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterAll(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('step 1: dirty every storage layer, cookie, permission, global, and route', async ({ context, page }) => {
    expect(context.__bwV8Slot).toBeTruthy();
    sharedUserDataDir = context.__bwV8Slot.userDataDir;
    expect(fs.existsSync(sharedUserDataDir)).toBe(true);

    await context.grantPermissions(['geolocation'], { origin: baseUrl });
    await context.route('**/intercepted', route => route.fulfill({ status: 200, body: 'from-test1-route' }));

    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    const sum = await page.evaluate(() => window.__mwBundleSum);
    expect(sum).toBeGreaterThan(0);

    const routedText = await page.evaluate(async () => (await fetch('/intercepted')).text());
    expect(routedText).toBe('from-test1-route');

    await page.evaluate(async () => {
      document.cookie = 'mw_session=secret_test_1; path=/';
      localStorage.setItem('mw_ls', 'leaked_1');
      sessionStorage.setItem('mw_ss', 'leaked_1');
      window.__mwGlobalLeak = 'leaked_1';

      await new Promise((resolve, reject) => {
        const req = indexedDB.open('mw_idb', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put('leaked_1', 'k1');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });

      const cache = await caches.open('mw_cache');
      await cache.put('/cached-item', new Response('leaked_1'));
    });

    const permState = await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state);
    expect(permState).toBe('granted');
  });

  test('step 2: sequential test on same slot starts 100% clean across all storage and overrides', async ({ context, page }) => {
    expect(context.__bwV8Slot).toBeTruthy();
    expect(context.__bwV8Slot.userDataDir).toBe(sharedUserDataDir);

    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    expect(await page.evaluate(() => window.__mwBundleSum)).toBeGreaterThan(0);

    const state = await page.evaluate(async () => {
      const idbVal = await new Promise((resolve) => {
        const req = indexedDB.open('mw_idb', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readonly');
          const getReq = tx.objectStore('kv').get('k1');
          getReq.onsuccess = () => { db.close(); resolve(getReq.result ?? null); };
          getReq.onerror = () => { db.close(); resolve(null); };
        };
        req.onerror = () => resolve(null);
      });
      const cacheKeys = await caches.keys();
      const perm = await navigator.permissions.query({ name: 'geolocation' });
      const fetched = await (await fetch('/intercepted')).text();
      return {
        cookie: document.cookie,
        ls: localStorage.getItem('mw_ls'),
        ss: sessionStorage.getItem('mw_ss'),
        globalLeak: window.__mwGlobalLeak ?? null,
        idbVal,
        cacheKeys,
        permState: perm.state,
        fetched,
      };
    });

    expect(state.cookie).toBe('');
    expect(state.ls).toBeNull();
    expect(state.ss).toBeNull();
    expect(state.globalLeak).toBeNull();
    expect(state.idbVal).toBeNull();
    expect(state.cacheKeys).toEqual([]);
    expect(state.permState).not.toBe('granted');
    expect(state.fetched).toBe('from-origin');
  });

  test('step 3: native Chromium V8 Code Cache directory is populated across sequential runs', async ({ context, page }) => {
    expect(context.__bwV8Slot).toBeTruthy();
    expect(context.__bwV8Slot.userDataDir).toBe(sharedUserDataDir);

    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    expect(await page.evaluate(() => window.__mwBundleSum)).toBeGreaterThan(0);

    const codeCacheDir = path.join(sharedUserDataDir, 'Default', 'Code Cache', 'js');
    expect(fs.existsSync(codeCacheDir)).toBe(true);
    const files = fs.readdirSync(codeCacheDir);
    expect(files.length).toBeGreaterThan(0);
  });

  test('step 4: install context-wide code that would run on every new page', async ({ context, page }) => {
    await context.addInitScript(() => { window.fromPreviousTest = true; });
    await context.exposeFunction('previousCallback', () => 42);
    await page.goto(baseUrl);
    expect(await page.evaluate(() => window.fromPreviousTest)).toBe(true);
    expect(await page.evaluate(() => window.previousCallback())).toBe(42);
  });

  test('step 5: a reused slot cannot execute the previous test’s code', async ({ page }) => {
    await page.goto(baseUrl);
    expect(await page.evaluate(() => [typeof window.fromPreviousTest, typeof window.previousCallback]))
      .toEqual(['undefined', 'undefined']);
  });

  test('step 6: write storage while the page closes', async ({ page }) => {
    await page.goto(baseUrl);
    await page.evaluate(() => {
      window.addEventListener('pagehide', () => localStorage.setItem('late', 'previous test'));
    });
  });

  test('step 7: the storage reset includes writes from pagehide', async ({ page }) => {
    await page.goto(baseUrl);
    expect(await page.evaluate(() => localStorage.getItem('late'))).toBeNull();
  });

  let observedPages = 0;
  test('step 8: observe pages for this test only', async ({ context, page }) => {
    context.on('page', () => ++observedPages);
    await page.goto(baseUrl);
    await context.newPage();
    expect(observedPages).toBe(1);
  });

  test('step 9: the previous listener cannot see the next test', async ({ context, page }) => {
    await page.goto(baseUrl);
    await context.newPage();
    expect(observedPages).toBe(1);
  });

  test('step 10: simulate loss of the cleanup session', async ({ context, page }) => {
    await page.goto(baseUrl);
    await page.evaluate(() => localStorage.setItem('dirty', 'yes'));
    context.newCDPSession = async () => { throw new Error('cleanup session unavailable'); };
  });

  test('step 11: a failed cleanup cannot return a dirty profile', async ({ page }) => {
    await page.goto(baseUrl);
    expect(await page.evaluate(() => localStorage.getItem('dirty'))).toBeNull();
  });
});
