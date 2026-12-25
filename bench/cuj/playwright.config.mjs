import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'dashboard-cuj.spec.mjs',
  timeout: 30000,
  retries: 0,
  workers: Number(process.env.PARALLEL || 4),
  reporter: 'line',
  use: {
    launchOptions: {
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    },
    ...(process.env.BROWSER_WS ? { connectOptions: { wsEndpoint: process.env.BROWSER_WS } } : {}),
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
