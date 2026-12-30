import { test, expect } from '@playwright/test';


test.describe.configure({ mode: 'parallel' });

let workerCounter = 0;

for (let i = 0; i < 24; i++) {
  test(`dashboard-cuj-${i}`, async ({ page }) => {
    const before = ++workerCounter;
    const base = process.env.CUJ_BASE_URL;
    const user = `tenant-${i}`;
    const alertTitle = `Checkout SLO Alert ${i}`;

    await page.goto(`${base}/dashboard`);
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel('Username').fill(user);
    await page.getByLabel('Password').fill('secret-pass');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByTestId('user-badge')).toHaveText(user);
    await expect(page.getByRole('status')).toHaveText('120 panels');

    await page.getByLabel('Filter panels').fill(`Service-${i % 12} `);
    await expect(page.getByRole('status')).toHaveText('10 panels');

    await page.getByRole('button', { name: 'New Alert' }).click();
    await page.getByLabel('Panel title').fill(alertTitle);
    await page.getByLabel('Threshold ms').fill(String(300 + i));
    await page.getByRole('button', { name: 'Create Panel' }).click();
    await expect(page.locator('#alert-modal')).toBeHidden();
    await page.getByLabel('Filter panels').fill(alertTitle);
    await expect(page.getByRole('status')).toHaveText('1 panels');

    await page.getByRole('link', { name: `${alertTitle} (${300 + i}ms)` }).click();
    await expect(page).toHaveURL(/\/panels\/custom-/);
    await expect(page.getByTestId('owner')).toHaveText(`Owner: ${user}`);
    await expect(page.getByTestId('threshold')).toHaveText(`Threshold: ${300 + i}ms`);
    await expect(page.getByRole('img', { name: 'Latency chart' })).toBeVisible();
    await page.getByRole('button', { name: 'Pin Panel' }).click();
    await expect(page.locator('#pin-status')).toContainText('Pinned custom-');
    expect(await page.evaluate(() => localStorage.getItem('pinned-panel'))).toMatch(/^custom-/);

    await page.getByRole('link', { name: 'Back to Dashboard' }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto(`${base}/dashboard`);
    await expect(page).toHaveURL(/\/login$/);

    expect(workerCounter).toBe(before);
  });
}
