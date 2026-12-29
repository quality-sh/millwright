import * as playwright from 'playwright-core';
import { chromium } from './client.ts';
export * from 'playwright-core';
export { chromium };
export default { ...playwright, chromium };
