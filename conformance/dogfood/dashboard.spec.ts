import { test, expect } from '@playwright/test';

test.describe.configure({ mode: 'parallel' });

for (let i = 1; i <= 8; i++) {
  test(`dashboard journey #${i} uses storageState, globalSetup env, setup-project env, and cached assets`, async ({ page }) => {
    expect(process.env.DOGFOOD_GLOBAL_TAG).toBe('global-setup-ok');
    expect(process.env.DOGFOOD_SETUP_ENV).toBe('from-setup-project');

    await page.goto('/dashboard');
    await expect(page.locator('#user')).toHaveText('alice');
    await expect(page.locator('#bundle')).toHaveText('v1');

    const me = await page.evaluate(async () => {
      const r = await fetch('/api/me');
      return r.json();
    });
    expect(me.user).toBe('alice');
    expect(typeof me.nonce).toBe('number');
  });
}
