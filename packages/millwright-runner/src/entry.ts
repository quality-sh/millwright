export { chromium, firefox, webkit, request } from './client.ts';
export { selectors } from './test-ids.ts';
import { test } from './dsl.ts';
export { test, mergeTests } from './dsl.ts';
export { expect, mergeExpects } from './expect.ts';
export { defineConfig } from '@playwright/test';
export * from 'playwright-core';
export default test;
