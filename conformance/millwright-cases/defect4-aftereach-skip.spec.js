import { test } from '@playwright/test';

let completed = false;
test.afterEach(() => {
  test.skip(completed, 'body completed before afterEach');
});

test('passed-body-with-aftereach-skip', async () => {
  completed = true;
});
