import * as playwright from 'playwright-core';
import { chromium, firefox, webkit, request } from './client.ts';
export * from 'playwright-core';
export { chromium, firefox, webkit, request };
export default { ...playwright, chromium, firefox, webkit, request };
