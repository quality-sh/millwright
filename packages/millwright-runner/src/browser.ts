import * as playwright from 'playwright-core';
import { chromium, firefox, webkit, request } from './client.ts';
import { selectors } from './test-ids.ts';
export * from 'playwright-core';
export { chromium, firefox, webkit, request, selectors };
export default { ...playwright, chromium, firefox, webkit, request, selectors };
