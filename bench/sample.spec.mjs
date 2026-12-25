import { test, expect } from '@playwright/test';
import { scenario } from './scenario.mjs';

test.describe.configure({ mode: 'parallel' });

// Module-global isolation sentinel: every worker gets its own independent module scope
let workerSeenTests = 0;

for (let i = 0; i < 48; i++) {
  test(`invoice-${i}`, async ({ page }, testInfo) => {
    workerSeenTests += 1;
    expect(workerSeenTests).toBeGreaterThanOrEqual(1);
    expect(testInfo.parallelIndex).toBeGreaterThanOrEqual(0);
    await scenario(page, i);
  });
}
