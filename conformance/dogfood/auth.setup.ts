import path from 'node:path';
import { test as setup, expect } from '@playwright/test';

setup('authenticate and persist storageState + produced env', async ({ page }) => {
  const authFile = path.join(process.env.DOGFOOD_TMP_DIR!, 'auth.json');
  expect(process.env.DOGFOOD_GLOBAL_TAG).toBe('global-setup-ok');

  await page.goto('/login');
  await page.click('#login-btn');
  await page.waitForURL('**/dashboard');
  await expect(page.locator('#user')).toHaveText('alice');
  await expect(page.locator('#bundle')).toHaveText('v1');

  await page.context().storageState({ path: authFile });
  // Propagate env produced by setup project to dependent projects (tests producedEnvByProjectId)
  process.env.DOGFOOD_SETUP_ENV = 'from-setup-project';
});
