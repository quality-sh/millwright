import { test, expect } from '@playwright/test';

// Four awaited API calls total 1.1s before logout.

test.describe.configure({ mode: 'parallel' });

for (let i = 0; i < Number(process.env.SPA_TESTS || 48); i++) {
  test(`spa-journey-${i}`, async ({ page }) => {
    const base = process.env.SPA_BASE_URL;
    const user = `eng-${i}@acme.test`;
    const proj = `Release-${i}`;

    // 1. Fresh context redirects to /login and loads immutable SPA bundles
    await page.goto(`${base}/app`);
    if (process.env.CHECK_PACK === '1')
      expect(await page.evaluate(() => location.hostname)).toMatch(/^t.+\.localhost$/);
    await expect(page).toHaveURL(/\/login$/);
    expect(await page.evaluate(() => window.__VENDOR_LOADED && window.__APP_READY)).toBe(true);

    // 2. Authenticate (250ms staging auth API) + load projects (300ms API)
    await page.getByLabel('Email').fill(user);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.getByTestId('user')).toHaveText(user);
    await expect(page.getByRole('status')).toHaveText('1 projects');

    // 3. Create project (250ms API + 300ms refresh)
    await page.getByLabel('Project name').fill(proj);
    await page.getByRole('button', { name: 'Add Project' }).click();
    await expect(page.getByRole('status')).toHaveText('2 projects');
    await expect(page.getByText(proj)).toBeVisible();

    if (process.__meter) {
      const impl = page._connection.toImpl(page);
      const ready = await page.evaluate(() => window.readyTimes);
      for (const t of ready) {
        const sleep = impl.__sleeps?.find(([a,b]) => a <= t && t <= b);
        process.__meter.tail += sleep ? sleep[1] - t : 0;
        process.__meter.ready++;
      }
    }
    // 4. Sign out and verify isolated session teardown
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
}
