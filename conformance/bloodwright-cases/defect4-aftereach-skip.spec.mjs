import { test } from '@playwright/test';

// Verifies Defect Fix #4 (workerMain.ts:429-430):
// calling test.skip() inside afterEach must record a failure rather than marking a passed test skipped.
test.afterEach(() => {
  test.skip(true, 'should fail instead of silently marking passed test skipped');
});

test('passed-body-with-aftereach-skip', async () => {
  // Body succeeds cleanly.
});
