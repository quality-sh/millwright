// Curated full-stack workload, not the upstream shared-account plugin suite.
const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');

async function render(page, url, title) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/ds/query' &&
      r.request().postData()?.includes('mw-testdata')),
    page.goto(url, { waitUntil: 'domcontentloaded' }),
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
        const api = page.request; // Shares the fresh browser context's cookie jar.
        const login = await api.post('/login', {
          data: { user: 'admin', password: process.env.GRAFANA_PASSWORD },
        });
        expect(login.status()).toBe(200);
        expect((await (await api.get('/api/user')).json()).login).toBe('admin');
        const seed = await (await api.get(`/api/dashboards/uid/walk-${hours}`)).json();
        await render(page, seed.meta.url, `Sample walk ${hours}`);

        const uid = randomUUID();
        const path = `/api/dashboards/uid/${uid}`;
        const dashboard = { ...seed.dashboard, id: null, uid, title: `Bench ${uid}`, version: 0 };
        const save = async (model, overwrite = false) => {
          expect(model.uid).toBe(uid);
          const response = await api.post('/api/dashboards/db', { data: { dashboard: model, overwrite } });
          expect(response.status(), await response.text()).toBe(200);
          return response.json();
        };
        const created = await save(dashboard);
        try {
          const saved = (await (await api.get(path)).json()).dashboard;
          saved.title = `Edited ${uid}`;
          saved.time.from = `now-${minutes}m`;
          saved.panels[0].title = `Walk ${uid}`;
          saved.panels[0].targets[0].seriesCount = series;
          expect(saved.id).toBe(created.id);
          const edited = await save(saved, true);
          expect(edited.version).toBeGreaterThan(created.version);
          const hits = await (await api.get(`/api/search?type=dash-db&query=${uid}`)).json();
          expect(hits.map(hit => hit.title)).toEqual([saved.title]);
          await render(page, hits[0].url, saved.panels[0].title);
        } finally {
          expect((await api.delete(path)).status()).toBe(200);
        }
        expect((await api.get(path)).status()).toBe(404);
      });
    }
  }
}
