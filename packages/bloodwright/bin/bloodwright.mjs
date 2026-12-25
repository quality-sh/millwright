#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectResourceBudget } from '../src/cgroup.mjs';
import { BrowserPool, resolveChromiumExecutable } from '../src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Apply Bloodwright's in-memory Tier-1 security & defect patches before loading Playwright
require(path.join(__dirname, '../src/patchLoader.cjs'));

function parseArgs(argv) {
  let workerIsolation = process.env.BLOODWRIGHT_WORKER_ISOLATION || 'virtual';
  let browserRootsArg = process.env.BLOODWRIGHT_BROWSER_ROOTS || 'auto';
  let strictIsolation = process.env.BLOODWRIGHT_STRICT_ISOLATION === '1';
  let adaptive = process.env.BLOODWRIGHT_ADAPTIVE === '1';
  let schedVerify = process.env.BLOODWRIGHT_SCHED_VERIFY === '1';
  let assetCache = process.env.BLOODWRIGHT_ASSET_CACHE === '1';
  let warmContexts = process.env.BLOODWRIGHT_WARM_CONTEXTS !== '0';
  let fastHeadless = process.env.BLOODWRIGHT_FAST_HEADLESS === '1';
  let printBudget = false;
  const passthrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--print-budget') {
      printBudget = true;
    } else if (arg === '--strict-isolation') {
      strictIsolation = true;
    } else if (arg === '--adaptive') {
      adaptive = true;
      schedVerify = true;
    } else if (arg === '--sched-verify') {
      schedVerify = true;
    } else if (arg === '--asset-cache') {
      assetCache = true;
    } else if (arg === '--no-asset-cache') {
      assetCache = false;
    } else if (arg === '--warm-contexts') {
      warmContexts = true;
    } else if (arg === '--no-warm-contexts') {
      warmContexts = false;
    } else if (arg === '--fast-headless') {
      fastHeadless = true;
    } else if (arg.startsWith('--worker-isolation=')) {
      workerIsolation = arg.split('=')[1];
    } else if (arg === '--worker-isolation' && argv[i + 1]) {
      workerIsolation = argv[++i];
    } else if (arg.startsWith('--browser-roots=')) {
      browserRootsArg = arg.split('=')[1];
    } else if (arg === '--browser-roots' && argv[i + 1]) {
      browserRootsArg = argv[++i];
    } else {
      passthrough.push(arg);
    }
  }

  if (!['virtual', 'thread', 'process'].includes(workerIsolation)) {
    throw new Error(`Invalid --worker-isolation="${workerIsolation}" (expected "virtual", "thread", or "process")`);
  }

  return { workerIsolation, browserRootsArg, strictIsolation, adaptive, schedVerify, assetCache, warmContexts, fastHeadless, printBudget, passthrough };
}

async function main() {
  const { workerIsolation, browserRootsArg, strictIsolation, adaptive, schedVerify, assetCache, warmContexts, fastHeadless, printBudget, passthrough } = parseArgs(process.argv.slice(2));
  const budget = detectResourceBudget();

  if (printBudget) {
    console.log(JSON.stringify(budget, null, 2));
    if (passthrough.length === 0)
      return;
  }

  const isTestCmd = passthrough.length === 0 || passthrough[0] === 'test';
  let rootCount = 0;
  if (isTestCmd && !process.env.PW_TEST_CONNECT_WS_ENDPOINT) {
    if (browserRootsArg === 'auto') {
      rootCount = budget.recommendedRoots;
    } else {
      rootCount = Number(browserRootsArg);
      if (!Number.isInteger(rootCount) || rootCount < 0)
        throw new Error(`Invalid --browser-roots="${browserRootsArg}"`);
    }
  }

  const playwrightPkgDir = path.dirname(require.resolve('@playwright/test/package.json'));
  const playwrightCli = path.join(playwrightPkgDir, 'cli.js');
  const runtimeBootstrapPath = path.join(__dirname, '../src/runtimeBootstrap.cjs');
  const chromeBin = resolveChromiumExecutable();
  const pwArgs = passthrough.length === 0 ? ['test'] : passthrough;

  // Fast path: in 'virtual' mode, run Playwright coordinator directly IN-PROCESS with lazy CDP-pipe
  // shared browser roots (saves extra wrapper Node process, WebSocket proxy, and N*142 MiB V8 isolates!)
  if (workerIsolation === 'virtual') {
    process.env.BLOODWRIGHT_WORKER_ISOLATION = 'virtual';
    process.env.BLOODWRIGHT_SHARED_BROWSER_ROOTS = String(rootCount);
    process.env.BLOODWRIGHT_STRICT_ISOLATION = strictIsolation ? '1' : '0';
    process.env.BLOODWRIGHT_ASSET_CACHE = assetCache ? '1' : '0';
    process.env.BLOODWRIGHT_WARM_CONTEXTS = warmContexts ? '1' : '0';
    process.env.BLOODWRIGHT_FAST_HEADLESS = fastHeadless ? '1' : '0';
    if (adaptive)
      process.env.BLOODWRIGHT_ADAPTIVE = '1';
    if (schedVerify)
      process.env.BLOODWRIGHT_SCHED_VERIFY = '1';
    if (chromeBin && !process.env.CHROME_BIN)
      process.env.CHROME_BIN = chromeBin;

    require(runtimeBootstrapPath);
    const { program } = require('playwright/lib/program');
    program.parse([process.execPath, playwrightCli, ...pwArgs]);
    return;
  }

  // 'thread' and 'process' modes: launch pooled loopback BrowserServer roots + spawn coordinator
  const { sharedAssetProxy } = require(path.join(__dirname, '../src/assetCache.cjs'));
  let proxyUrl = null;
  if (assetCache && rootCount > 0) {
    proxyUrl = await sharedAssetProxy.ensureStarted();
  }
  let pool = null;
  let endpoints = [];
  if (rootCount > 0) {
    const { chromium } = require('playwright-core');
    pool = new BrowserPool(chromium, {
      rootCount,
      executablePath: chromeBin,
      ...(proxyUrl ? { launchOptions: { proxy: { server: proxyUrl } } } : {}),
    });
    endpoints = await pool.start();
  }

  const env = {
    ...process.env,
    BLOODWRIGHT_WORKER_ISOLATION: workerIsolation,
    BLOODWRIGHT_BROWSER_ENDPOINTS: JSON.stringify(endpoints),
    BLOODWRIGHT_STRICT_ISOLATION: strictIsolation ? '1' : '0',
    ...(chromeBin && !process.env.CHROME_BIN ? { CHROME_BIN: chromeBin } : {}),
  };

  if (workerIsolation === 'process' && endpoints.length > 0 && !env.PW_TEST_CONNECT_WS_ENDPOINT) {
    env.PW_TEST_CONNECT_WS_ENDPOINT = endpoints[0];
  }

  const nodeArgs = ['--require', runtimeBootstrapPath, playwrightCli, ...pwArgs];

  try {
    const child = spawn(process.execPath, nodeArgs, {
      stdio: 'inherit',
      env,
      cwd: process.cwd(),
    });
    const code = await new Promise((resolve, reject) => {
      child.on('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
      child.on('error', reject);
    });
    process.exitCode = code;
  } finally {
    if (pool)
      await pool.close();
    if (proxyUrl)
      await sharedAssetProxy.close();
  }
}

main().catch((err) => {
  console.error('[bloodwright]', err?.stack || err);
  process.exitCode = 1;
});
