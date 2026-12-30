import { test, expect } from '@playwright/test';


test.describe.configure({ mode: 'parallel' });

let moduleGlobalCounter = 0;

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_env_overlay
async function verifyVirtualSlotIsolation(i, page, testInfo) {
  const observedBefore = ++moduleGlobalCounter;
  process.env.MILLWRIGHT_SLOT_SENTINEL = `slot-${i}`;

  const origin = 'http://virtual-isolation.test';
  await page.route(`${origin}/**`, r => r.fulfill({ contentType: 'text/html', body: `<h1>Slot ${i}</h1>` }));
  await page.goto(`${origin}/`);

  expect(await page.evaluate(() => localStorage.getItem('who'))).toBeNull();
  await page.evaluate(val => localStorage.setItem('who', val), `slot-${i}`);

  await new Promise(r => setTimeout(r, 150));

  expect(moduleGlobalCounter).toBe(observedBefore);
  expect(process.env.MILLWRIGHT_SLOT_SENTINEL).toBe(`slot-${i}`);
  expect(await page.evaluate(() => localStorage.getItem('who'))).toBe(`slot-${i}`);
  expect(testInfo.parallelIndex).toBeGreaterThanOrEqual(0);
  expect(testInfo.parallelIndex).toBeLessThan(4);
}

for (let i = 0; i < 4; i++) {
  test(`virtual-slot-${i}`, async ({ page }, testInfo) => verifyVirtualSlotIsolation(i, page, testInfo));
}
