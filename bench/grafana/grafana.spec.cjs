// Curated full-stack workload, not the upstream shared-account plugin suite.
const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');

async function request(page, url, body, method = body ? 'POST' : 'GET', expected = 200) {
  const result = await page.evaluate(async ({ url, method, body }) => {
    const response = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }, { url, method, body });
  expect(result.status, `${method} ${url}: ${result.data.message}`).toBe(expected);
  return result.data;
}

async function render(page, url, title) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/ds/query' &&
      r.request().postData()?.includes('mw-testdata'), { timeout: 0 }),
    page.goto(url, { waitUntil: 'domcontentloaded', timeout: 0 }),
  ]);
  expect(response.ok()).toBeTruthy();
  const { results } = await response.json();
  expect(results.A.frames[0].data.values[0].length).toBeGreaterThan(1);
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible({ timeout: 30000 });
  await expect(page.locator('.uplot canvas').first()).toBeVisible({ timeout: 30000 });
}

for (const hours of [1, 6]) {
  for (const minutes of [5, 15, 30, 60]) {
    for (let series = 1; series <= 8; series++) {
      test(`Grafana ${hours}h sample → ${minutes}m / ${series} series`, async ({ page }) => {
        // Establish the tunnel origin and authenticate over Chromium's connection.
        await page.goto('/api/health', { waitUntil: 'domcontentloaded', timeout: 0 });
        await request(page, '/login', { user: 'admin', password: process.env.GRAFANA_PASSWORD });
        expect((await request(page, '/api/user')).login).toBe('admin');
        const seed = await request(page, `/api/dashboards/uid/walk-${hours}`);
        await render(page, seed.meta.url, `Sample walk ${hours}`);

        const uid = randomUUID();
        const path = `/api/dashboards/uid/${uid}`;
        const dashboard = { ...seed.dashboard, id: null, uid, title: `Bench ${uid}`, version: 0 };
        const save = async (model, overwrite = false) => {
          expect(model.uid).toBe(uid);
          return request(page, '/api/dashboards/db', { dashboard: model, overwrite });
        };
        const created = await save(dashboard);
        try {
          const saved = (await request(page, path)).dashboard;
          saved.title = `Edited ${uid}`;
          saved.time.from = `now-${minutes}m`;
          saved.panels[0].title = `Walk ${uid}`;
          saved.panels[0].targets[0].seriesCount = series;
          expect(saved.id).toBe(created.id);
          const edited = await save(saved, true);
          expect(edited.version).toBeGreaterThan(created.version);
          const hits = await request(page, `/api/search?type=dash-db&query=${uid}`);
          expect(hits.map(hit => hit.title)).toEqual([saved.title]);
          await render(page, hits[0].url, saved.panels[0].title);
        } finally {
          await request(page, path, undefined, 'DELETE');
        }
        await request(page, path, undefined, 'GET', 404);
      });
    }
  }
}
