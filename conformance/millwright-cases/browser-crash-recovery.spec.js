import { test, expect } from '@playwright/test';

// Verifies that if a pooled Chromium root disconnects/crashes mid-run, Millwright
// automatically evicts the dead browser + warm contexts and transparently respawns a
// fresh pooled Chromium root for the next test without poisoning subsequent tests.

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
    // Simulate unexpected pooled browser crash/disconnect
    await browser.close();
    expect(browser.isConnected()).toBe(false);
  });

  test('step 2: next test transparently acquires a freshly respawned pooled root', async ({ page }) => verifyRespawnedBrowserStep(page));
});
