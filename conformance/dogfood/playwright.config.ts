import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.DOGFOOD_PORT || 41793);
const tmpDir = process.env.DOGFOOD_TMP_DIR || path.join(__dirname, '../runs/dogfood-tmp');
const authFile = path.join(tmpDir, 'auth.json');

export default defineConfig({
  testDir: __dirname,
  fullyParallel: true,
  workers: 4,
  timeout: 15000,
  reporter: 'line',
  globalSetup: path.join(__dirname, 'global-setup.ts'),
  globalTeardown: path.join(__dirname, 'global-teardown.ts'),
  webServer: {
    command: `node ${path.join(__dirname, 'app-server.mjs')}`,
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: false,
    timeout: 10000,
    env: { ...process.env, DOGFOOD_PORT: String(port) },
  },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    launchOptions: {
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    },
  },
  projects: [
    {
      name: 'setup',
      testMatch: /.*\.setup\.ts/,
    },
    {
      name: 'chromium',
      testMatch: /.*\.spec\.ts/,
      dependencies: ['setup'],
      use: {
        storageState: authFile,
      },
    },
  ],
});
