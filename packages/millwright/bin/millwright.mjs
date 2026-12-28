#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectResourceBudget } from '../src/cgroup.mjs';
import { BrowserPool, resolveChromiumExecutable } from '../src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const { resolveMillwrightOptions } = require(path.join(__dirname, '../src/configLoader.js'));

async function main() {
  // V8 sizes the young generation at startup, before the virtual coordinator runs.
  const semi = process.env.MILLWRIGHT_NODE_SEMI_SPACE_MB;
  if (semi !== undefined) {
    if (!/^[1-9]\d*$/.test(semi) || !Number.isSafeInteger(Number(semi)))
      throw new Error('MILLWRIGHT_NODE_SEMI_SPACE_MB must be a positive integer');
    const flag = `--max-semi-space-size=${semi}`;
    if (!process.execArgv.includes(flag)) {
      const child = spawn(process.execPath, [...process.execArgv, flag, ...process.argv.slice(1)], {
        stdio: 'inherit',
        env: { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, flag].filter(Boolean).join(' ') },
      });
      process.exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
      return;
    }
  }
  // Subcommand: `millwright coord [args...]` launches the Rust work-stealing HTTP coordinator
  if (process.argv[2] === 'coord') {
    const { resolveSchedBinary } = require(path.join(__dirname, '../src/schedulerBridge.js'));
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

  // Subcommand: `millwright profile [options] [-- <playwright-args...>]` audits suite
  // compatibility and measures concurrency density + skew to recommend a millwright.config.json
  if (process.argv[2] === 'profile') {
    const {
      parseProfileCliArgs,
      runWorkloadProfile,
      formatProfileReport,
    } = require(path.join(__dirname, '../src/workloadProfiler.js'));
    const budget = detectResourceBudget();
    const defaultSampleWorkers = Math.min(4, Math.max(2, Math.floor(budget.effectiveCpus || 2)));
    const parsed = parseProfileCliArgs(process.argv.slice(3), defaultSampleWorkers);
    const report = await runWorkloadProfile({
      autotune: parsed.autotune,
      sampleTests: parsed.sampleTests,
      budget,
      cwd: process.cwd(),
      playwrightArgs: parsed.playwrightArgs,
      sampleWorkers: parsed.sampleWorkers,
      staticOnly: parsed.staticOnly,
      writeConfigPath: parsed.writeConfigPath,
      millwrightBin: path.join(__dirname, 'millwright.mjs'),
      env: process.env,
    });
    if (parsed.autotune && !report.winner) process.exitCode = 1;
    if (parsed.jsonOutput) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write(formatProfileReport(report) + '\n');
    }
    return;
  }

  const {
    workerIsolation,
    nodeHosts,
    browserRootsArg,
    strictIsolation,
    adaptive,
    schedVerify,
    assetCache,
    warmContexts,
    fastHeadless,
    lazyPaint,
    v8CodeCache,
    packV8cc,
    packRenderers,
    rendererLimit: configuredRendererLimit,
    packOriginMode,
    packHostInvariantAssets,
    packConfig,
    timewarp,
    coordinatorUrl,
    runId,
    runnerId,
    authToken,
    waitForReclaim,
    printBudget,
    passthrough,
  } = await resolveMillwrightOptions(process.argv.slice(2), process.env, process.cwd());
  // Resolve once before patch installation; child coordinators inherit explicit false too.
  Object.assign(process.env, {
    MILLWRIGHT_STRICT_ISOLATION: strictIsolation ? '1' : '0',
    MILLWRIGHT_ADAPTIVE: adaptive ? '1' : '0',
    MILLWRIGHT_SCHED_VERIFY: schedVerify ? '1' : '0',
    MILLWRIGHT_WAIT_FOR_RECLAIM: waitForReclaim ? '1' : '0',
    MILLWRIGHT_WARM_CONTEXTS: warmContexts ? '1' : '0',
    MILLWRIGHT_FAST_HEADLESS: fastHeadless ? '1' : '0',
    MILLWRIGHT_LAZY_PAINT: lazyPaint ? '1' : '0',
    MILLWRIGHT_ASSET_CACHE: assetCache ? '1' : '0',
    MILLWRIGHT_V8_CODE_CACHE: v8CodeCache ? '1' : '0',
    MILLWRIGHT_PACK_V8CC: packV8cc ? '1' : '0',
    MILLWRIGHT_PACK_RENDERERS: packRenderers ? '1' : '0',
    MILLWRIGHT_PACK_HOST_INVARIANT_ASSETS: packHostInvariantAssets ? '1' : '0',
  });
  if (!timewarp) delete process.env.MILLWRIGHT_TIMEWARP;
  require('../src/patchLoader.js');
  const budget = detectResourceBudget();
  const rendererLimit = configuredRendererLimit || (packRenderers ? String(budget.packedRendererLimit) : '');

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
  const runtimeBootstrapPath = path.join(__dirname, '../src/runtimeBootstrap.js');
  const chromeBin = resolveChromiumExecutable();
  const pwArgs = passthrough.length === 0 ? ['test'] : passthrough;
  const serializedPackConfig = JSON.stringify(packConfig);
  if (v8CodeCache)
    process.env.MILLWRIGHT_V8_FAST_RESET ??= '1';

  // Fast path: in 'virtual' mode, run Playwright coordinator directly IN-PROCESS with lazy CDP-pipe
  // shared browser roots (saves extra wrapper Node process, WebSocket proxy, and N*142 MiB V8 isolates!)
  if (workerIsolation === 'virtual') {
    process.env.MILLWRIGHT_WORKER_ISOLATION = 'virtual';
    process.env.MILLWRIGHT_NODE_HOSTS = String(nodeHosts);
    process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS = String(rootCount);
    if (browserRootsArg !== 'auto')
      process.env.MILLWRIGHT_EXPLICIT_BROWSER_ROOTS = String(rootCount);
    else
      delete process.env.MILLWRIGHT_EXPLICIT_BROWSER_ROOTS;
    process.env.MILLWRIGHT_PACK_ORIGIN_MODE = packOriginMode;
    process.env.MILLWRIGHT_PACK_CONFIG = serializedPackConfig;
    if (rendererLimit)
      process.env.MILLWRIGHT_RENDERER_LIMIT = String(rendererLimit);
    if (timewarp)
      process.env.MILLWRIGHT_TIMEWARP = String(timewarp);
    if (coordinatorUrl)
      process.env.MILLWRIGHT_COORDINATOR_URL = coordinatorUrl;
    if (runId)
      process.env.MILLWRIGHT_RUN_ID = runId;
    if (runnerId)
      process.env.MILLWRIGHT_RUNNER_ID = runnerId;
    if (authToken)
      process.env.MILLWRIGHT_COORD_TOKEN = authToken;
    if (chromeBin && !process.env.CHROME_BIN)
      process.env.CHROME_BIN = chromeBin;

    require(runtimeBootstrapPath);
    const { program } = require('playwright/lib/program');
    program.parse([process.execPath, playwrightCli, ...pwArgs]);
    return;
  }

  // 'thread' and 'process' modes: launch pooled loopback BrowserServer roots + spawn coordinator
  const { sharedAssetProxy } = require(path.join(__dirname, '../src/assetCache.js'));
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
    MILLWRIGHT_PACK_ORIGIN_MODE: packOriginMode,
    MILLWRIGHT_PACK_CONFIG: serializedPackConfig,
    ...(rendererLimit ? { MILLWRIGHT_RENDERER_LIMIT: String(rendererLimit) } : {}),
    ...(timewarp ? { MILLWRIGHT_TIMEWARP: String(timewarp) } : {}),
    ...(coordinatorUrl ? { MILLWRIGHT_COORDINATOR_URL: coordinatorUrl } : {}),
    ...(runId ? { MILLWRIGHT_RUN_ID: runId } : {}),
    ...(runnerId ? { MILLWRIGHT_RUNNER_ID: runnerId } : {}),
    ...(authToken ? { MILLWRIGHT_COORD_TOKEN: authToken } : {}),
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
