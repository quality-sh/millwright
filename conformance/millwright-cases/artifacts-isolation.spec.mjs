import { test, expect } from '@playwright/test';

// Verifies parallel trace + screenshot-on-failure + error-context isolation across concurrent
// single-isolate virtual workers (zero cross-worker trace or screenshot leakage).

test.describe.configure({ mode: 'parallel' });

test.use({
  trace: 'on',
  screenshot: 'only-on-failure',
});

test('artifact-pass: records own trace with zero failure screenshots', async ({ page }) => {
  await page.setContent('<h1 id="ok">passing worker page</h1>');
  await page.waitForTimeout(200);
  await expect(page.locator('#ok')).toHaveText('passing worker page');
});

test('artifact-fail: captures own failure screenshot, trace, and error-context only', async ({ page }) => {
  await page.setContent('<h1 id="bad">failing worker page</h1>');
  await page.waitForTimeout(100);
  expect(await page.locator('#bad').textContent()).toBe('intentionally-different');
});
