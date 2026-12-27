import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'spa-wait.spec.mjs',
  timeout: Number(process.env.SPA_TIMEOUT || 30000),
  expect: { timeout: Number(process.env.SPA_EXPECT || 5000) },
  retries: 0,
  workers: Number(process.env.PARALLEL || 4),
  reporter: process.env.BENCH_STEPS ? [['dot'], ['../step-probe.cjs'], ['json', {outputFile:process.env.PLAYWRIGHT_JSON_OUTPUT_FILE}]] : 'line',
  use: {
    baseURL: process.env.SPA_BASE_URL,
    launchOptions: {
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    },
    ...(process.env.BROWSER_WS ? { connectOptions: { wsEndpoint: process.env.BROWSER_WS } } : {}),
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
