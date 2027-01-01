import type { BrowserContextOptions } from 'playwright-core';

export const defaultTerminal = process.env.CI ? 'dot' : 'list';
export const defaultMatch = '**/*.@(spec|test).?(c|m)[jt]s?(x)';
export const contextDefaults: BrowserContextOptions = {
  acceptDownloads: true,
  bypassCSP: false,
  colorScheme: 'light',
  hasTouch: false,
  ignoreHTTPSErrors: false,
  isMobile: false,
  javaScriptEnabled: true,
  locale: 'en-US',
  offline: false,
  serviceWorkers: 'allow',
  viewport: { width: 1280, height: 720 },
};
