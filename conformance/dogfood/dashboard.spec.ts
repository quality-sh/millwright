import fs from 'node:fs';
import { test, expect } from '@playwright/test';

test.describe.configure({ mode: 'parallel' });

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_produced_env
async function verifyDashboardSessionAndProducedEnv(page: import('@playwright/test').Page) {
  expect(process.env.DOGFOOD_GLOBAL_TAG).toBe('global-setup-ok');
  expect(process.env.DOGFOOD_SETUP_ENV).toBe('from-setup-project');

  if (process.env.DOGFOOD_HOST_LOG) {
    fs.appendFileSync(process.env.DOGFOOD_HOST_LOG, JSON.stringify({
      pid: process.pid,
      coordPid: process.env.MILLWRIGHT_COORD_PID ? Number(process.env.MILLWRIGHT_COORD_PID) : null,
      hostId: process.env.MILLWRIGHT_WORKER_HOST_ID ?? null,
      hostGen: process.env.MILLWRIGHT_WORKER_HOST_GEN ?? null,
      globalTag: process.env.DOGFOOD_GLOBAL_TAG,
      setupEnv: process.env.DOGFOOD_SETUP_ENV,
    }) + '\n');
  }

  await page.goto('/dashboard');
  await expect(page.locator('#user')).toHaveText('alice');
  await expect(page.locator('#bundle')).toHaveText('v1');

  const me = await page.evaluate(async () => {
    const r = await fetch('/api/me');
    return r.json();
  });
  expect(me.user).toBe('alice');
  expect(typeof me.nonce).toBe('number');
}

for (let i = 1; i <= 8; i++) {
  test(`dashboard journey #${i} uses storageState, globalSetup env, setup-project env, and cached assets`, async ({ page }) => verifyDashboardSessionAndProducedEnv(page));
}
