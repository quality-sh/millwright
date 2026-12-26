import fs from 'node:fs';
import { test, expect } from '@playwright/test';

// Phase 3C Option B Witness Spec: Sharded Multi-Host Synthetic-Origin Isolation.
// Executed by conformance/sharded-hosts-witness.js under:
//   --node-hosts=2 --pack-renderers --pack-origin-mode=passthrough
//   --pack-host-invariant-assets --renderer-limit=4 --asset-cache --lazy-paint --workers=8

test.describe.configure({ mode: 'parallel' });

// @provenance verification: examples
// @provenance rule: rule_mw_sharded_syn_origin_isolation
async function runShardedPackedSlotTest(i, context, page) {
  const baseUrl = process.env.SHARDED_TEST_SERVER_URL;
  if (!baseUrl) {
    throw new Error('SHARDED_TEST_SERVER_URL must be set by sharded-hosts-witness.js');
  }
  const port = new URL(baseUrl).port;
  const coordPid = Number(process.env.MILLWRIGHT_COORD_PID || '0');
  const hostId = process.env.MILLWRIGHT_WORKER_HOST_ID;
  const hostGen = Number(process.env.MILLWRIGHT_WORKER_HOST_GEN || '0');

  expect(coordPid).toBeGreaterThan(0);
  expect(process.pid).not.toBe(coordPid);
  expect(hostId === '0' || hostId === '1').toBe(true);
  expect(hostGen).toBeGreaterThanOrEqual(1);
  expect(context.__bwPackedSession).toBeTruthy();

  // Navigate via 302 redirect emitting a wildcard Domain=.localhost cookie
  await page.goto(`${baseUrl}/redirect?id=${i}`, { waitUntil: 'load' });

  // Per-test route mock must remain strictly isolated to this test's page
  await context.route('**/mocked', route => route.fulfill({ status: 200, body: `sharded-mock-${i}` }));

  // Transparent URL parity
  expect(page.url()).toBe(`${baseUrl}/app?id=${i}`);
  await expect(page).toHaveURL(`${baseUrl}/app?id=${i}`);
  await expect(page.locator('#ok')).toHaveText('ready');
  expect(context.pages().length).toBe(1);

  // Dirty every browser storage layer + JS global, then hold briefly so all 8 workers overlap across both hosts
  await page.evaluate(async (id) => {
    document.cookie = `client_c=c_${id}; path=/`;
    localStorage.setItem('k', `ls_${id}`);
    sessionStorage.setItem('k', `ss_${id}`);
    window.__globalTag = `g_${id}`;
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('mw_sharded_idb', 1);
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
    const cache = await caches.open('mw_sharded_cache');
    await cache.put('/item', new Response(`cache_${id}`));
  }, i);

  await page.waitForTimeout(200);

  const state = await page.evaluate(async () => {
    const echo = await (await fetch('/api/echo', { method: 'POST' })).json();
    const mocked = await (await fetch('/mocked')).text();
    const idbVal = await new Promise((resolve) => {
      const req = indexedDB.open('mw_sharded_idb', 1);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readonly');
        const g = tx.objectStore('kv').get('k');
        g.onsuccess = () => { db.close(); resolve(g.result); };
      };
    });
    const c = await caches.open('mw_sharded_cache');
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
  expect(state.mocked).toBe(`sharded-mock-${i}`);

  // Synthetic Host header must include unique host+gen prefix: h<0|1>g<gen>-t<slot>-o<origin>.localhost:<port>
  expect(state.echo.host).toMatch(new RegExp(`^h[01]g\\d+-t\\d+-o\\d+\\.localhost:${port}$`));
  expect(state.echo.host.startsWith(`h${hostId}g${hostGen}-`)).toBe(true);
  expect(state.echo.origin).toBe(`http://${state.echo.host}`);
  expect(state.echo.cookie).toBe(`srv_cookie=val_${i}; client_c=c_${i}`);

  if (process.env.SHARDED_HOST_LOG) {
    fs.appendFileSync(process.env.SHARDED_HOST_LOG, JSON.stringify({
      idx: i,
      pid: process.pid,
      coordPid,
      hostId,
      hostGen,
      synHost: state.echo.host,
    }) + '\n');
  }
}

for (let i = 0; i < 16; i++) {
  test(`sharded-packed-slot-${i}: unique h{id}g{gen} synthetic origin and zero cross-test collision`, async ({ context, page }) => {
    await runShardedPackedSlotTest(i, context, page);
  });
}
