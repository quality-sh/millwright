import { test, expect } from '@playwright/test';


test.describe.configure({ mode: 'parallel' });

for (let i = 0; i < Number(process.env.SPA_TESTS || 48); i++) {
  test(`spa-journey-${i}`, async ({ page }) => {
    const base = process.env.SPA_BASE_URL;
    const user = `eng-${i}@acme.test`;
    const proj = `Release-${i}`;

    await page.goto(`${base}/app`);
    if (process.env.CHECK_PACK === '1')
      expect(await page.evaluate(() => location.hostname)).toMatch(/^t.+\.localhost$/);
    await expect(page).toHaveURL(/\/login$/);
    expect(await page.evaluate(() => window.__VENDOR_LOADED && window.__APP_READY)).toBe(true);

    await page.getByLabel('Email').fill(user);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.getByTestId('user')).toHaveText(user);
    await expect(page.getByRole('status')).toHaveText('1 projects');

    await page.getByLabel('Project name').fill(proj);
    await page.getByRole('button', { name: 'Add Project' }).click();
    await expect(page.getByRole('status')).toHaveText('2 projects');
    await expect(page.getByText(proj)).toBeVisible();

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
}
