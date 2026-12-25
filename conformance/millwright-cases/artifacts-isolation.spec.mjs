import { test, expect } from '@playwright/test';

// Verifies parallel trace + screenshot-on-failure + error-context isolation across concurrent
// single-isolate virtual workers (zero cross-worker trace or screenshot leakage).

test.describe.configure({ mode: 'parallel' });

test.use({
  trace: 'on',
  screenshot: 'only-on-failure',
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
// @provenance rule: rule_mw_warm_context_purity
async function verifyPassingArtifactIsolation(page) {
  await page.setContent('<h1 id="ok">passing worker page</h1>');
  await page.waitForTimeout(200);
  await expect(page.locator('#ok')).toHaveText('passing worker page');
}

test('artifact-pass: records own trace with zero failure screenshots', async ({ page }) => verifyPassingArtifactIsolation(page));

test('artifact-fail: captures own failure screenshot, trace, and error-context only', async ({ page }) => {
  await page.setContent('<h1 id="bad">failing worker page</h1>');
  await page.waitForTimeout(100);
  expect(await page.locator('#bad').textContent()).toBe('intentionally-different');
});
