import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'cases',
  timeout: 10000,
  retries: 0,
  workers: 1,
  reporter: './reporter.mjs',
  use: {
    launchOptions: {
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
