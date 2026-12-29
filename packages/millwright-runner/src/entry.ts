import { test } from './dsl.ts';
export { test, mergeTests } from './dsl.ts';
export { expect } from './expect.ts';
export { defineConfig, mergeExpects } from '@playwright/test';
export * from 'playwright-core';
export default test;
