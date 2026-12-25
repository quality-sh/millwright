import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveChromiumExecutable } from '../packages/bloodwright/src/browserPool.mjs';
import { scenario } from './scenario.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const bloodwrightBin = path.join(repoRoot, 'packages/bloodwright/bin/bloodwright.mjs');
const chromeBin = resolveChromiumExecutable();

const [arm, parallelStr] = process.argv.slice(2);
const parallel = Number(parallelStr || 8);

const commonEnv = {
  ...process.env,
  PARALLEL: String(parallel),
  ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
};

function spawnAndWait(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd: __dirname, stdio: 'inherit', env });
    proc.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    proc.on('error', reject);
  });
}

if (arm === 'async') {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, ...(chromeBin ? { executablePath: chromeBin } : {}) });
  let index = 0;
  let passed = 0;
  try {
    await Promise.all(
      Array.from({ length: parallel }, async () => {
        while (index < 48) {
          const i = index++;
          const context = await browser.newContext();
          try {
            const page = await context.newPage();
            await scenario(page, i);
            passed++;
          } finally {
            await context.close();
          }
        }
      }),
    );
    assert.equal(passed, 48);
    console.log(`48 passed (async ceiling, n=${parallel})`);
  } finally {
    await browser.close();
  }
} else if (arm === 'stock') {
  process.exitCode = await spawnAndWait(
    process.execPath,
    [playwrightCli, 'test', '-c', path.join(__dirname, 'playwright.config.mjs'), `--workers=${parallel}`],
    commonEnv,
  );
} else if (arm === 'stock-pooled') {
  const { chromium } = require('playwright-core');
  const server = await chromium.launchServer({
    host: '127.0.0.1',
    headless: true,
    ...(chromeBin ? { executablePath: chromeBin } : {}),
  });
  try {
    process.exitCode = await spawnAndWait(
      process.execPath,
      [playwrightCli, 'test', '-c', path.join(__dirname, 'playwright.config.mjs'), `--workers=${parallel}`],
      { ...commonEnv, BROWSER_WS: server.wsEndpoint() },
    );
  } finally {
    await server.close();
  }
} else if (arm === 'bloodwright-1root' || arm === 'bloodwright-2roots') {
  const roots = arm === 'bloodwright-1root' ? '1' : '2';
  process.exitCode = await spawnAndWait(
    process.execPath,
    [
      bloodwrightBin,
      '--worker-isolation=virtual',
      `--browser-roots=${roots}`,
      'test',
      '-c', path.join(__dirname, 'playwright.config.mjs'),
      `--workers=${parallel}`,
    ],
    commonEnv,
  );
} else {
  console.error(`Unknown arm: ${arm}`);
  process.exitCode = 2;
}
