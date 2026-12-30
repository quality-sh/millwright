import { test } from '@playwright/test';

test.afterEach(() => {
  test.skip(true, 'should fail instead of silently marking passed test skipped');
});

test('passed-body-with-aftereach-skip', async () => {
});
