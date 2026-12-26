#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectResourceBudget } from '../src/cgroup.mjs';
import { BrowserPool, resolveChromiumExecutable } from '../src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Apply Millwright's in-memory Tier-1 security & defect patches before loading Playwright
require(path.join(__dirname, '../src/patchLoader.cjs'));

function parseArgs(argv) {
  let workerIsolation = process.env.MILLWRIGHT_WORKER_ISOLATION || 'virtual';
  let browserRootsArg = process.env.MILLWRIGHT_BROWSER_ROOTS || 'auto';
  let strictIsolation = process.env.MILLWRIGHT_STRICT_ISOLATION === '1';
  let adaptive = process.env.MILLWRIGHT_ADAPTIVE === '1';
  let schedVerify = process.env.MILLWRIGHT_SCHED_VERIFY === '1';
  let assetCache = process.env.MILLWRIGHT_ASSET_CACHE === '1';
  let warmContexts = process.env.MILLWRIGHT_WARM_CONTEXTS !== '0';
  let fastHeadless = process.env.MILLWRIGHT_FAST_HEADLESS === '1';
  let lazyPaint = process.env.MILLWRIGHT_LAZY_PAINT === '1';
  let v8CodeCache = process.env.MILLWRIGHT_V8_CODE_CACHE === '1';
  let packRenderers = process.env.MILLWRIGHT_PACK_RENDERERS === '1';
  let rendererLimit = process.env.MILLWRIGHT_RENDERER_LIMIT || '';
  let timewarp = process.env.MILLWRIGHT_TIMEWARP || '';
  let coordinatorUrl = process.env.MILLWRIGHT_COORDINATOR_URL || '';
  let runId = process.env.MILLWRIGHT_RUN_ID || '';
  let runnerId = process.env.MILLWRIGHT_RUNNER_ID || '';
  let authToken = process.env.MILLWRIGHT_COORD_TOKEN || '';
  let waitForReclaim = process.env.MILLWRIGHT_WAIT_FOR_RECLAIM === '1';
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
    } else if (arg === '--lazy-paint') {
      lazyPaint = true;
    } else if (arg === '--no-lazy-paint') {
      lazyPaint = false;
    } else if (arg === '--v8-code-cache') {
      v8CodeCache = true;
    } else if (arg === '--no-v8-code-cache') {
      v8CodeCache = false;
    } else if (arg === '--pack-renderers') {
      packRenderers = true;
    } else if (arg === '--no-pack-renderers') {
      packRenderers = false;
    } else if (arg.startsWith('--renderer-limit=')) {
      rendererLimit = arg.split('=')[1];
    } else if (arg === '--renderer-limit' && argv[i + 1]) {
      rendererLimit = argv[++i];
    } else if (arg === '--timewarp') {
      timewarp = '10';
    } else if (arg.startsWith('--timewarp=')) {
      timewarp = arg.split('=')[1];
    } else if (arg === '--no-timewarp') {
      timewarp = '';
    } else if (arg === '--wait-for-reclaim') {
      waitForReclaim = true;
    } else if (arg.startsWith('--coordinator-url=')) {
      coordinatorUrl = arg.split('=').slice(1).join('=');
    } else if (arg === '--coordinator-url' && argv[i + 1]) {
      coordinatorUrl = argv[++i];
    } else if (arg.startsWith('--run-id=')) {
      runId = arg.split('=').slice(1).join('=');
    } else if (arg === '--run-id' && argv[i + 1]) {
      runId = argv[++i];
    } else if (arg.startsWith('--runner-id=')) {
      runnerId = arg.split('=').slice(1).join('=');
    } else if (arg === '--runner-id' && argv[i + 1]) {
      runnerId = argv[++i];
    } else if (arg.startsWith('--auth-token=')) {
      authToken = arg.split('=').slice(1).join('=');
    } else if (arg === '--auth-token' && argv[i + 1]) {
      authToken = argv[++i];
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

  return {
    workerIsolation,
    browserRootsArg,
    strictIsolation,
    adaptive,
    schedVerify,
    assetCache,
    warmContexts,
    fastHeadless,
    lazyPaint,
    v8CodeCache,
    packRenderers,
    rendererLimit,
    timewarp,
    coordinatorUrl,
    runId,
    runnerId,
    authToken,
    waitForReclaim,
    printBudget,
    passthrough,
  };
}

async function main() {
  // Subcommand: `millwright coord [args...]` launches the Rust work-stealing HTTP coordinator
  if (process.argv[2] === 'coord') {
    const { resolveSchedBinary } = require(path.join(__dirname, '../src/schedulerBridge.cjs'));
    const bin = resolveSchedBinary();
    if (!bin) {
      throw new Error('[millwright] millwright-sched binary not found; build with `cargo build --release --bin millwright-sched` or install platform package');
    }
    const child = spawn(bin, ['serve', ...process.argv.slice(3)], { stdio: 'inherit', env: process.env });
    const forwardSig = (sig) => {
      try { child.kill(sig); } catch {}
    };
    process.on('SIGINT', forwardSig);
    process.on('SIGTERM', forwardSig);
    process.exitCode = await new Promise((resolve, reject) => {
      child.on('exit', (code, sig) => resolve(code ?? (sig ? 0 : 1)));
      child.on('error', reject);
    });
    process.off('SIGINT', forwardSig);
    process.off('SIGTERM', forwardSig);
    return;
  }

  const {
    workerIsolation,
    browserRootsArg,
    strictIsolation,
    adaptive,
    schedVerify,
    assetCache,
    warmContexts,
    fastHeadless,
    lazyPaint,
    v8CodeCache,
    packRenderers,
    rendererLimit,
    timewarp,
    coordinatorUrl,
    runId,
    runnerId,
    authToken,
    waitForReclaim,
    printBudget,
    passthrough,
  } = parseArgs(process.argv.slice(2));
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
      rootCount = (v8CodeCache || packRenderers) ? 1 : budget.recommendedRoots;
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
    process.env.MILLWRIGHT_WORKER_ISOLATION = 'virtual';
    process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS = String(rootCount);
    process.env.MILLWRIGHT_STRICT_ISOLATION = strictIsolation ? '1' : '0';
    process.env.MILLWRIGHT_ASSET_CACHE = assetCache ? '1' : '0';
    process.env.MILLWRIGHT_WARM_CONTEXTS = warmContexts ? '1' : '0';
    process.env.MILLWRIGHT_FAST_HEADLESS = fastHeadless ? '1' : '0';
    process.env.MILLWRIGHT_LAZY_PAINT = lazyPaint ? '1' : '0';
    process.env.MILLWRIGHT_V8_CODE_CACHE = v8CodeCache ? '1' : '0';
    process.env.MILLWRIGHT_PACK_RENDERERS = packRenderers ? '1' : '0';
    if (rendererLimit)
      process.env.MILLWRIGHT_RENDERER_LIMIT = String(rendererLimit);
    if (timewarp)
      process.env.MILLWRIGHT_TIMEWARP = String(timewarp);
    if (adaptive)
      process.env.MILLWRIGHT_ADAPTIVE = '1';
    if (schedVerify)
      process.env.MILLWRIGHT_SCHED_VERIFY = '1';
    if (coordinatorUrl)
      process.env.MILLWRIGHT_COORDINATOR_URL = coordinatorUrl;
    if (runId)
      process.env.MILLWRIGHT_RUN_ID = runId;
    if (runnerId)
      process.env.MILLWRIGHT_RUNNER_ID = runnerId;
    if (authToken)
      process.env.MILLWRIGHT_COORD_TOKEN = authToken;
    if (waitForReclaim)
      process.env.MILLWRIGHT_WAIT_FOR_RECLAIM = '1';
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
    MILLWRIGHT_WORKER_ISOLATION: workerIsolation,
    MILLWRIGHT_BROWSER_ENDPOINTS: JSON.stringify(endpoints),
    MILLWRIGHT_STRICT_ISOLATION: strictIsolation ? '1' : '0',
    MILLWRIGHT_LAZY_PAINT: lazyPaint ? '1' : '0',
    MILLWRIGHT_V8_CODE_CACHE: v8CodeCache ? '1' : '0',
    MILLWRIGHT_PACK_RENDERERS: packRenderers ? '1' : '0',
    ...(rendererLimit ? { MILLWRIGHT_RENDERER_LIMIT: String(rendererLimit) } : {}),
    ...(timewarp ? { MILLWRIGHT_TIMEWARP: String(timewarp) } : {}),
    ...(adaptive ? { MILLWRIGHT_ADAPTIVE: '1' } : {}),
    ...(schedVerify ? { MILLWRIGHT_SCHED_VERIFY: '1' } : {}),
    ...(coordinatorUrl ? { MILLWRIGHT_COORDINATOR_URL: coordinatorUrl } : {}),
    ...(runId ? { MILLWRIGHT_RUN_ID: runId } : {}),
    ...(runnerId ? { MILLWRIGHT_RUNNER_ID: runnerId } : {}),
    ...(authToken ? { MILLWRIGHT_COORD_TOKEN: authToken } : {}),
    ...(waitForReclaim ? { MILLWRIGHT_WAIT_FOR_RECLAIM: '1' } : {}),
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
  console.error('[millwright]', err?.stack || err);
  process.exitCode = 1;
});
