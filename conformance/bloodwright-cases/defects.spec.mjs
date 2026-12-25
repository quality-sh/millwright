import http from 'node:http';
import { test, expect } from '@playwright/test';

// Verifies Bloodwright's 4 ratified upstream Playwright v1.62.1 defect fixes
// (res_fix_four_upstream_playwright_defects / req_documented_upstream_defect_fixes).

test('defect-1: trial:true blocks page input events even with force:true and dragAndDrop', async ({ page }) => {
  await page.setContent(`
    <button id="btn" onclick="window.__clicks = (window.__clicks || 0) + 1">Click me</button>
    <div id="src" draggable="true" onmousedown="window.__dragEvents = (window.__dragEvents || 0) + 1" style="width:40px;height:40px;background:red;">S</div>
    <div id="dst" onmouseup="window.__dragEvents = (window.__dragEvents || 0) + 1" ondrop="window.__dragEvents = (window.__dragEvents || 0) + 1" style="width:40px;height:40px;background:blue;">D</div>
  `);
  await page.locator('#btn').click({ force: true, trial: true });
  expect(await page.evaluate(() => window.__clicks || 0)).toBe(0);

  await page.dragAndDrop('#src', '#dst', { trial: true });
  expect(await page.evaluate(() => window.__dragEvents || 0)).toBe(0);

  // Control: real click without trial still fires
  await page.locator('#btn').click();
  expect(await page.evaluate(() => window.__clicks)).toBe(1);
});

test('defect-2: expectTypes rejects null cleanly and toHaveURL(predicate) validates receiver', async () => {
  await expect(async () => {
    await expect(null).toBeVisible();
  }).rejects.toThrow(/toBeVisible can be only used with Locator object, was called with null/);

  await expect(async () => {
    await expect(null).toHaveURL(url => url.href.includes('example'));
  }).rejects.toThrow(/toHaveURL can be only used with Page object, was called with null/);
});

test('defect-3: expect.poll(...).toBeOK() succeeds on real APIResponse probes', async ({ request }) => {
  let attempts = 0;
  const server = http.createServer((_req, res) => {
    attempts++;
    res.writeHead(attempts >= 2 ? 200 : 503, { 'content-type': 'text/plain' });
    res.end(attempts >= 2 ? 'ready' : 'warming');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await expect.poll(async () => request.get(`http://127.0.0.1:${port}/health`), {
      intervals: [10],
      timeout: 3000,
    }).toBeOK();
    expect(attempts).toBe(2);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
