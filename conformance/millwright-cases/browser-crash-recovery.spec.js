import { test, expect } from '@playwright/test';


// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
async function verifyRespawnedBrowserStep(page) {
  await page.setContent('<div id="s2">recovered cleanly</div>');
  await expect(page.locator('#s2')).toHaveText('recovered cleanly');
}

test.describe.serial('pooled browser crash auto-respawn', () => {
  test('step 1: force-close pooled browser mid-run', async ({ browser, page }) => {
    await page.setContent('<div id="s1">before crash</div>');
    await expect(page.locator('#s1')).toHaveText('before crash');
    await browser.close();
    expect(browser.isConnected()).toBe(false);
  });

  test('step 2: next test transparently acquires a freshly respawned pooled root', async ({ page }) => verifyRespawnedBrowserStep(page));
});
