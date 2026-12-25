import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'bloodwright-cases',
  timeout: 15000,
  retries: 0,
  workers: 4,
  reporter: 'line',
  use: {
    launchOptions: {
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
