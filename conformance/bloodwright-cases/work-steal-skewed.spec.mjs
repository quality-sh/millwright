import fs from 'node:fs';
import { test, expect } from '@playwright/test';

// Skewed 9-test suite (2 heavy 900ms specs + 7 fast 120ms specs) used to prove
// Bloodwright's Rust dynamic cross-runner work-stealing eliminates static --shard tails
// while guaranteeing exactly-once execution across N concurrent runners.

test.describe.configure({ mode: 'parallel' });

const cases = [
  ['slow-checkout-1', 900],
  ['slow-checkout-2', 900],
  ['fast-nav-1', 120],
  ['fast-nav-2', 120],
  ['fast-nav-3', 120],
  ['fast-nav-4', 120],
  ['fast-nav-5', 120],
  ['fast-nav-6', 120],
  ['fast-nav-7', 120],
];

for (const [name, delayMs] of cases) {
  test(`ws-${name}`, async () => {
    await new Promise(r => setTimeout(r, delayMs));
    if (process.env.WS_EXEC_LOG) {
      fs.appendFileSync(
        process.env.WS_EXEC_LOG,
        JSON.stringify({ name, runner: process.env.BLOODWRIGHT_RUNNER_ID || 'static', ts: Date.now() }) + '\n',
      );
    }
    expect(delayMs).toBeGreaterThan(0);
  });
}
