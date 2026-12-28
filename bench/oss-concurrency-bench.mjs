#!/usr/bin/env node
/**
 * Two-Runner OSS Concurrency Capacity Benchmark (Stock Playwright vs Millwright).
 *
 * Designed to run on a dedicated benchmark runner (Job 2) against a live open-source
 * web application hosted on a separate runner (Job 1) over an ephemeral tunnel
 * (bore HTTP or cloudflared HTTPS), eliminating app-server CPU contention on the
 * test runner.
 *
 * Sweeps Stock Playwright vs Millwright across increasing worker counts (W = 4, 8, 16, 32...)
 * on the exact same pinned @playwright/test@1.62.1 + Chromium binary, measuring:
 *   1. Max 100%-pass concurrency W & max comfortable concurrency W (p95 <= 2.0x stock baseline)
 *   2. Per-test duration p50 / p95 / max and starvation ratio vs stock baseline
 *   3. Peak whole-tree PSS (MiB) and MiB per concurrent worker
 *   4. Actual observed peak OS processes & Chromium renderers
 *   5. Tests/min and concurrency density (Tests/min per GiB)
 *   6. Millwright workload profiler recommendations (`millwright profile`)
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureWorkerTiming } from './overlap.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MILLWRIGHT_BIN = path.join(REPO_ROOT, 'packages/millwright/bin/millwright.mjs');
const STOCK_PW_CLI = path.join(REPO_ROOT, 'node_modules/@playwright/test/cli.js');
const MW_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

const SAMPLE_INTERVAL_MS = 150;
const COOLDOWN_MS = 1500;
const COMFORTABLE_P95_RATIO = 2.0;
const probe = process.env.BENCH_PROBE === 'true';
const nativeFour = process.env.TWO_CPU === 'false';
const diagnose = process.env.BENCH_DIAGNOSE === 'true';
const skipPss = process.env.BENCH_SKIP_PSS === 'true';
const cpuTrace = process.env.BENCH_CPU_TRACE === 'true';
const protocolSweep = process.env.BENCH_PROTOCOL_SWEEP === 'true';
const candidate = process.env.BENCH_CANDIDATE && JSON.parse(process.env.BENCH_CANDIDATE);
const cpuSweep = protocolSweep || process.env.BENCH_CPU_SWEEP === 'true';
const acfFlag = '--experimental-async-context-frame';
const supportsAcf = process.versions.node.startsWith('22.') && process.allowedNodeEnvironmentFlags.has(acfFlag);
const nodeFastpath = { stacks: true, race: true, nodeFastpath: true };
const wave0Pace = { focusedOnly: true, env: { MILLWRIGHT_WAVE0_PACE: '1' } };
const megaStack = { ...nodeFastpath, ...wave0Pace, chromium: 'chromium-combo' };
const strictSlots = { cache: true, httpsCache: true,
  env: { MILLWRIGHT_MEGA_STACK: '1', MILLWRIGHT_V8_IN_PLACE: '1' } };
const packedModules = { shipping: true, focusedOnly: true, packed: true,
  env: { MILLWRIGHT_PACK_V8CC: '1' } };
const warmPatch = variant => ({ ...variant, env: { ...variant.env, MILLWRIGHT_PATCH_CACHE: '1' } });
const cpuVariants = protocolSweep ? {
  semi32: { shipping: true, focusedOnly: true, env: { MILLWRIGHT_NODE_SEMI_SPACE_MB: '32' } },
  'st-bs-notf': { shipping: true, focusedOnly: true, chromium: 'st-bs-notf' },
  v8cc: { cache: true, httpsCache: true },
  'https-cache': { httpsCache: true },
  'v8cc-preseed': { cache: true, httpsCache: true, preseed: true },
  stock: {},
  millwright: {},
  'one-write': { pipe: 'one-write' },
  cbor: { pipe: 'cbor' },
  locator: { locator: true },
  window: { overlap: true },
  stacks: { stacks: true, race: true },
  'node-fastpath': nodeFastpath,
  ...(supportsAcf ? { 'node-fastpath-acf': { ...nodeFastpath, acf: true } } : {}),
  'protocol-combined': { pipe: 'cbor', locator: true, stacks: true, race: true },
  'cbor-profile': { pipe: 'cbor', codecProfile: true },
  'wave0-pace': wave0Pace,
  'v8-safe': { chromium: 'v8-safe' },
  'v8-optin': { chromium: 'v8-optin' },
  'page-lifecycle': { chromium: 'page-lifecycle' },
  'chromium-combo': { chromium: 'chromium-combo' },
  'mega-stack': megaStack,
  'v8cc-fast': { cache: true, httpsCache: true,
    env: { MILLWRIGHT_MEGA_STACK: '1', MILLWRIGHT_V8_IN_PLACE: '0' } },
  'v8cc-20ms': strictSlots,
  'v8cc-20ms-pc': warmPatch(strictSlots),
  'mega-https-cache': { ...megaStack, httpsCache: true },
  'packed-https': { ...megaStack, packed: true },
  'packed-v8cc': packedModules,
  'packed-v8cc-pc': warmPatch({ ...packedModules, env: { ...packedModules.env, MILLWRIGHT_UPSTREAM_STATS: '1' } }),
  'packed-v8cc-h2': warmPatch({ ...packedModules, env: { ...packedModules.env, MILLWRIGHT_UPSTREAM_STATS: '1', MILLWRIGHT_UPSTREAM_H2: '1' } }),
  'packed-v8cc-zero-churn': warmPatch({ ...packedModules,
    env: { ...packedModules.env, MILLWRIGHT_PACK_ZERO_CHURN: '1' } }),
  'mega-stack-acf': { ...megaStack, acf: supportsAcf },
  'adaptive-knee': { focusedOnly: true, adaptive: true },
  direct: { assetCache: false },
  'repeat-control': {},
} : {
  stock: {},
  millwright: {},
  'step-stacks': { stacks: true },
  stacks: { stacks: true, race: true },
  'no-stream': { noStream: true },
  'v8-cache': { cache: true },
  'v8-no-stream': { cache: true, noStream: true },
  combined: { stacks: true, race: true, cache: true, noStream: true },
  'repeat-control': {},
};
const clockTicks = probe ? Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout) : 0;

const MILLWRIGHT_MODES = {
  'default-virtual': {
    label: 'millwright (default-virtual)',
    flags: ['--worker-isolation=virtual', '--lazy-paint', '--asset-cache'],
    description: '--worker-isolation=virtual --lazy-paint --asset-cache',
  },
  'v8-cache': {
    label: 'millwright (v8-cache)',
    flags: ['--worker-isolation=virtual', '--lazy-paint', '--asset-cache', '--v8-code-cache'],
    description: '--worker-isolation=virtual --lazy-paint --asset-cache --v8-code-cache',
  },
  'pack-renderers': {
    label: 'millwright (pack-renderers)',
    flags: [
      '--worker-isolation=virtual',
      '--lazy-paint',
      '--asset-cache',
      '--pack-renderers',
      '--pack-origin-mode=passthrough',
    ],
    description: '--worker-isolation=virtual --lazy-paint --asset-cache --pack-renderers --pack-origin-mode=passthrough',
  },
  'sharded-2h': {
    label: 'millwright (sharded-2h)',
    flags: ['--worker-isolation=virtual', '--node-hosts=2', '--lazy-paint', '--asset-cache'],
    description: '--worker-isolation=virtual --node-hosts=2 --lazy-paint --asset-cache',
  },
};

function parseCliArgs(argv) {
  const opts = {
    targetApp: process.env.TARGET_APP || 'xyflow',
    appDir: process.env.APP_DIR || '/tmp/target-app',
    targetUrl: process.env.TARGET_URL || '',
    tunnelMode: process.env.TUNNEL_MODE || 'bore',
    workersRaw: process.env.WORKERS_LIST || '4,8,16,32',
    repeatEach: Number(process.env.REPEAT_EACH || 1),
    stockMaxWorkers: Number(process.env.STOCK_MAX_WORKERS || 256),
    comparePaint: process.env.COMPARE_PAINT === 'true',
    millwrightMode: process.env.MILLWRIGHT_MODE || 'default-virtual',
    specFilter: (process.env.SPEC_FILTER || '').trim(),
    maxDefaultTests: Number(process.env.MAX_DEFAULT_TESTS ?? '56'),
    perRunTimeoutSec: Number(process.env.PER_RUN_TIMEOUT_SEC ?? '240'),
    outDir: process.env.OUT_DIR || path.join(REPO_ROOT, 'bench/results/oss-two-runner'),
    summaryFile: process.env.GITHUB_STEP_SUMMARY || '',
    runProfile: process.env.RUN_PROFILE !== 'false' && process.env.RUN_PROFILE !== '0',
    runLiveProfile: process.env.RUN_LIVE_PROFILE !== 'false' && process.env.RUN_LIVE_PROFILE !== '0',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--target-app') opts.targetApp = next();
    else if (arg.startsWith('--target-app=')) opts.targetApp = arg.slice('--target-app='.length);
    else if (arg === '--app-dir') opts.appDir = next();
    else if (arg.startsWith('--app-dir=')) opts.appDir = arg.slice('--app-dir='.length);
    else if (arg === '--target-url') opts.targetUrl = next();
    else if (arg.startsWith('--target-url=')) opts.targetUrl = arg.slice('--target-url='.length);
    else if (arg === '--tunnel-mode') opts.tunnelMode = next();
    else if (arg.startsWith('--tunnel-mode=')) opts.tunnelMode = arg.slice('--tunnel-mode='.length);
    else if (arg === '--workers') opts.workersRaw = next();
    else if (arg.startsWith('--workers=')) opts.workersRaw = arg.slice('--workers='.length);
    else if (arg === '--millwright-mode') opts.millwrightMode = next();
    else if (arg.startsWith('--millwright-mode=')) opts.millwrightMode = arg.slice('--millwright-mode='.length);
    else if (arg === '--spec-filter') opts.specFilter = (next() || '').trim();
    else if (arg.startsWith('--spec-filter=')) opts.specFilter = arg.slice('--spec-filter='.length).trim();
    else if (arg === '--max-default-tests') opts.maxDefaultTests = Number(next());
    else if (arg.startsWith('--max-default-tests=')) opts.maxDefaultTests = Number(arg.slice('--max-default-tests='.length));
    else if (arg === '--per-run-timeout-sec') opts.perRunTimeoutSec = Number(next());
    else if (arg.startsWith('--per-run-timeout-sec=')) opts.perRunTimeoutSec = Number(arg.slice('--per-run-timeout-sec='.length));
    else if (arg === '--out-dir') opts.outDir = next();
    else if (arg.startsWith('--out-dir=')) opts.outDir = arg.slice('--out-dir='.length);
    else if (arg === '--summary-file') opts.summaryFile = next();
    else if (arg.startsWith('--summary-file=')) opts.summaryFile = arg.slice('--summary-file='.length);
    else if (arg === '--no-profile') opts.runProfile = false;
    else if (arg === '--no-live-profile') opts.runLiveProfile = false;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node bench/oss-concurrency-bench.mjs [options]
  --target-app <xyflow|lexical|miniflux|spa-wait|grafana|super-productivity>
  --app-dir <path>
  --target-url <http(s)://...>
  --tunnel-mode <bore|cloudflared|local>
  --workers <4,8,16,32>
  --millwright-mode <default-virtual|v8-cache|pack-renderers|sharded-2h>
  --spec-filter <paths | grep:pattern | ALL>
  --max-default-tests <N>  (default 56; 0 = unlimited)
  --per-run-timeout-sec <N> (default 240)
  --out-dir <path>
  --summary-file <path>
  --no-profile / --no-live-profile`);
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!opts.targetUrl) {
    throw new Error('Missing required --target-url (or TARGET_URL env var)');
  }
  if (!/^https?:\/\//i.test(opts.targetUrl)) {
    throw new Error(`Invalid --target-url "${opts.targetUrl}": must start with http:// or https://`);
  }
  if (!MILLWRIGHT_MODES[opts.millwrightMode]) {
    throw new Error(
      `Invalid --millwright-mode "${opts.millwrightMode}". Valid: ${Object.keys(MILLWRIGHT_MODES).join(', ')}`,
    );
  }

  const workersList = opts.workersRaw.split(',').map(Number);
  if ([...workersList, opts.stockMaxWorkers, opts.repeatEach].some(n => !Number.isInteger(n) || n < 1 || n > 256)) {
    throw new Error('Workers, stock limit and repetitions must be integers from 1 to 256');
  }
  opts.workersList = Array.from(new Set(workersList)).sort((a, b) => a - b);
  if (opts.workersList[0] > opts.stockMaxWorkers) throw new Error('Include a stock baseline in the sweep');
  // Playwright runs in the upstream workspace, not the benchmark driver's cwd.
  opts.outDir = path.resolve(opts.outDir);
  opts.targetUrl = opts.targetUrl.replace(/\/+$/, '');
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(val, digits = 1) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function durationSummary(durations) {
  const sorted = durations.toSorted((a, b) => a - b);
  return {
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted.at(-1) ?? 0,
    meanMs: sorted.length ? Math.round(sorted.reduce((sum, ms) => sum + ms, 0) / sorted.length) : 0,
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function getGitHeadInfo(dir) {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  const sha = res.status === 0 ? res.stdout.trim() : 'unknown';
  const branchRes = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : 'unknown';
  return { sha, branch };
}

function benchStat(file) {
  const dir = process.env.BENCH_CGROUP;
  return dir ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : null;
}

function cpuUsec() {
  const stat = benchStat('cpu.stat');
  return stat ? Number(stat.match(/^usage_usec (\d+)/m)[1]) : null;
}

function oomKills() {
  const events = benchStat('memory.events');
  return events ? Number(events.match(/^oom_kill (\d+)/m)[1]) : null;
}

function pressure() {
  return Object.fromEntries(['cpu', 'io', 'memory'].map(resource => {
    const raw = benchStat(`${resource}.pressure`);
    return [resource, raw ? Number(raw.match(/^some .*total=(\d+)/m)[1]) : null];
  }));
}

function getRunnerHardware() {
  const cpus = os.availableParallelism();
  const totalMemGiB = round(Number(benchStat('memory.max') ?? os.totalmem()) / (1024 ** 3), 2);
  let memAvailableGiB = null;
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) memAvailableGiB = round(Number(m[1]) / (1024 * 1024), 2);
  } catch {}
  return {
    platform: `${os.platform()}/${os.arch()}`,
    hostVcpus: os.cpus().length,
    hostMemGiB: round(os.totalmem() / (1024 ** 3), 2),
    nodeVersion: process.version,
    vcpus: cpus,
    ...(nativeFour ? { cpuMax: benchStat('cpu.max') } : {}),
    totalMemGiB,
    memAvailableGiB,
  };
}

function getAppAdapter(targetApp, appDir, targetUrl) {
  switch (targetApp) {
    case 'spa-wait':
      return {
        ...getAppAdapter('miniflux', appDir, targetUrl),
        id: targetApp,
        repoUrl: 'bench/spa-wait',
        testTimeoutMs: 30_000,
        extraEnv: { SPA_TESTS: '256', SPA_BASE_URL: targetUrl },
      };
    case 'grafana':
    case 'miniflux':
      return {
        id: targetApp,
        repoUrl: targetApp === 'grafana' ? 'https://hub.docker.com/r/grafana/grafana-oss' : 'https://github.com/miniflux/v2.git',
        testCwd: appDir,
        configPath: path.join(appDir, 'mw-bench.config.mjs'),
        testDirRel: './e2e',
        baseURL: `${targetUrl}/`,
        testTimeoutMs: targetApp === 'grafana' ? 120_000 : 90_000,
        viewport: { width: 1280, height: 720 },
        testIgnore: [],
        defaultExcludePatterns: [],
        playwrightPkgJsonPaths: [],
        linkNodeModulesDirs: [path.join(appDir, 'node_modules')],
        patchRepo: () => [],
      };
    case 'xyflow': {
      const testCwd = path.join(appDir, 'tests/playwright');
      return {
        id: 'xyflow',
        repoUrl: 'https://github.com/xyflow/xyflow.git',
        testCwd,
        configPath: path.join(testCwd, 'mw-bench.config.mjs'),
        testDirRel: './e2e',
        baseURL: `${targetUrl}/`,
        testTimeoutMs: 30_000,
        viewport: { width: 1280, height: 720 },
        testIgnore: [],
        defaultExcludePatterns: [/screenshot/i, /visual/i, /react-wiring/i],
        extraEnv: { FRAMEWORK: 'react' },
        playwrightPkgJsonPaths: [
          path.join(appDir, 'tests/playwright/package.json'),
          path.join(appDir, 'package.json'),
        ],
        linkNodeModulesDirs: [
          path.join(appDir, 'tests/playwright/node_modules'),
          path.join(appDir, 'node_modules'),
        ],
        patchRepo: () => [],
      };
    }

    case 'lexical': {
      const testCwd = appDir;
      return {
        id: 'lexical',
        repoUrl: 'https://github.com/facebook/lexical.git',
        testCwd,
        configPath: path.join(testCwd, 'mw-bench.config.mjs'),
        testDirRel: './packages/lexical-playground/__tests__',
        baseURL: targetUrl,
        extraEnv: { E2E_BROWSER: 'chromium', E2E_EDITOR_MODE: 'rich-text', E2E_PORT: '4000' },
        playwrightPkgJsonPaths: [
          path.join(appDir, 'package.json'),
          path.join(appDir, 'packages/lexical-playground/package.json'),
        ],
        linkNodeModulesDirs: [
          path.join(appDir, 'node_modules'),
          path.join(appDir, 'packages/lexical-playground/node_modules'),
        ],
        patchRepo: () => [],
      };
    }

    case 'super-productivity': {
      const testCwd = appDir;
      const e2eDir = path.join(appDir, 'e2e');
      return {
        id: 'super-productivity',
        repoUrl: 'https://github.com/johannesjo/super-productivity.git',
        testCwd,
        configPath: path.join(e2eDir, 'mw-bench.config.mjs'),
        testDirRel: './tests',
        baseURL: targetUrl,
        testTimeoutMs: 45_000,
        viewport: { width: 1280, height: 800 },
        testIgnore: [
          '**/sync/**',
          '**/supersync/**',
          '**/webdav/**',
          '**/dropbox/**',
          '**/local-file-sync/**',
          '**/pwa/**',
        ],
        defaultExcludePatterns: [/sync/i, /webdav/i, /dropbox/i, /screenshot/i, /pwa/i, /electron/i],
        extraEnv: { BASE_URL: targetUrl, E2E_BASE_URL: targetUrl },
        playwrightPkgJsonPaths: [
          path.join(appDir, 'package.json'),
          path.join(appDir, 'e2e/package.json'),
        ],
        linkNodeModulesDirs: [
          path.join(appDir, 'node_modules'),
          path.join(appDir, 'e2e/node_modules'),
        ],
        patchRepo: () => {
          const patched = [];
          const fixturesDir = path.join(appDir, 'e2e/fixtures');
          const utilsDir = path.join(appDir, 'e2e/utils');
          const scanDirs = [fixturesDir, utilsDir].filter((d) => fs.existsSync(d));
          const walk = (dir) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) {
                walk(full);
              } else if (/\.[cm]?[jt]s$/.test(ent.name)) {
                const orig = fs.readFileSync(full, 'utf8');
                if (!orig.includes('http://localhost:4200')) continue;
                const next = orig
                  .replace(
                    /`http:\/\/localhost:4200/g,
                    '`${(process.env.TARGET_URL || "http://localhost:4200").replace(/\\/+$/, "")}',
                  )
                  .replace(
                    /(['"])http:\/\/localhost:4200(['"])/g,
                    '(process.env.TARGET_URL || "http://localhost:4200")',
                  );
                if (next !== orig) {
                  fs.writeFileSync(full, next, 'utf8');
                  patched.push(path.relative(appDir, full));
                }
              }
            }
          };
          for (const d of scanDirs) walk(d);
          return patched;
        },
      };
    }

    default:
      throw new Error(`Unsupported --target-app "${targetApp}". Expected: xyflow, lexical, miniflux, grafana, super-productivity`);
  }
}

function detectOriginalPlaywrightVersions(pkgJsonPaths) {
  const found = [];
  for (const p of pkgJsonPaths) {
    const pkg = readJsonSafe(p);
    if (!pkg) continue;
    const ver =
      pkg.devDependencies?.['@playwright/test'] ||
      pkg.dependencies?.['@playwright/test'] ||
      pkg.devDependencies?.playwright ||
      pkg.dependencies?.playwright ||
      null;
    if (ver) {
      found.push({ file: p, version: ver });
    }
  }
  return found;
}

function symlinkForce(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    const st = fs.lstatSync(linkPath);
    if (st.isSymbolicLink() || st.isFile()) {
      fs.unlinkSync(linkPath);
    } else if (st.isDirectory()) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  } catch {
    // Does not exist yet
  }
  fs.symlinkSync(target, linkPath, 'dir');
}

function pinPlaywrightToMillwright(adapter) {
  const mwPwPkg = readJsonSafe(path.join(MW_NODE_MODULES, '@playwright/test/package.json'));
  const mwPwVersion = mwPwPkg?.version || 'unknown';

  const packagesToLink = [
    ['@playwright', 'test'],
    ['playwright'],
    ['playwright-core'],
  ];

  const linkedPaths = [];
  for (const nmDir of adapter.linkNodeModulesDirs) {
    for (const segs of packagesToLink) {
      const src = path.join(MW_NODE_MODULES, ...segs);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(nmDir, ...segs);
      symlinkForce(src, dst);
      linkedPaths.push(dst);
    }
  }

  return {
    pinnedVersion: mwPwVersion,
    millwrightPlaywrightRealpath: fs.realpathSync(path.join(MW_NODE_MODULES, '@playwright/test')),
    linkedPaths,
  };
}

function writeBenchmarkConfig(adapter, chromeBin) {
  if (adapter.id === 'lexical') {
    // Keep upstream CI, viewport, timing and reporting. Only the remote host
    // starts the playground. List mode overrides reporters with --reporter=json.
    fs.writeFileSync(adapter.configPath, `
import upstream from './playwright.config.mjs';
const { webServer, ...config } = upstream;
const projects = config.projects.filter(p => p.name === 'chromium');
if (!config.forbidOnly || config.timeout !== 150000 || config.use.actionTimeout !== 10000 ||
    config.use.navigationTimeout !== 30000 || projects.length !== 1 || projects[0].use.launchOptions.slowMo !== 50)
  throw Error('Unexpected Lexical CI configuration');
export default {
  ...config, retries: 0,
  projects: projects.map(p => ({ ...p, use: { ...p.use,
    launchOptions: { ...p.use.launchOptions, executablePath: process.env.CHROME_BIN,
      args: [...(p.use.launchOptions.args || []), ...JSON.parse(process.env.BENCH_CHROME_ARGS || '[]')] } } })),
  reporter: [...config.reporter, ['json', { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE }],
    ...(process.env.BENCH_STEPS ? [[${JSON.stringify(path.join(__dirname,'step-probe.cjs'))}]] : [])],
};
`);
    return adapter.configPath;
  }
  const configObj = {
    testDir: adapter.testDirRel,
    fullyParallel: true,
    forbidOnly: false,
    retries: 0,
    timeout: adapter.testTimeoutMs,
    testIgnore: adapter.testIgnore,
    use: {
      baseURL: adapter.baseURL,
      viewport: adapter.viewport,
      trace: 'off',
      video: 'off',
      screenshot: 'off',
      ...(chromeBin ? { launchOptions: { executablePath: chromeBin } } : {}),
    },
  };

  const content = `// Auto-generated by bench/oss-concurrency-bench.mjs for apples-to-apples
// two-runner benchmarking (zero local webServer, pinned @playwright/test@1.62.1).
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: ${JSON.stringify(configObj.testDir)},
  fullyParallel: true,
  forbidOnly: false,
  retries: 0,
  timeout: ${configObj.timeout},
  testIgnore: ${JSON.stringify(configObj.testIgnore)},
  reporter: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE
    ? [['json', { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE }],
       ...(process.env.BENCH_STEPS ? [[${JSON.stringify(path.join(__dirname, 'step-probe.cjs'))}]] : [])]
    : 'dot',
  use: {
    baseURL: process.env.TARGET_URL ? ${adapter.baseURL.endsWith('/') ? 'process.env.TARGET_URL.replace(/\\/+$/, "") + "/"' : 'process.env.TARGET_URL.replace(/\\/+$/, "")'} : ${JSON.stringify(configObj.use.baseURL)},
    viewport: ${JSON.stringify(configObj.use.viewport)},
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: { executablePath: process.env.CHROME_BIN, args: JSON.parse(process.env.BENCH_CHROME_ARGS || '[]') },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: ${JSON.stringify(configObj.use.viewport)},
      },
    },
  ],
});
`;
  fs.writeFileSync(adapter.configPath, content, 'utf8');
  return adapter.configPath;
}

function buildCleanEnv(adapter, chromeBin, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      k.startsWith('MILLWRIGHT_') ||
      k === 'BENCH_PIPE' || k === 'BENCH_LOCATOR' || k === 'BENCH_WINDOW' || k === 'BENCH_CODEC_PROFILE' || k === 'BENCH_STEPS' ||
      k === 'TEST_WORKER_INDEX' ||
      k === 'TEST_PARALLEL_INDEX' ||
      k === 'PLAYWRIGHT_JSON_OUTPUT_FILE' ||
      k === 'PLAYWRIGHT_JSON_OUTPUT_NAME'
    ) {
      continue;
    }
    env[k] = v;
  }
  const existingNodePath = env.NODE_PATH ? `${MW_NODE_MODULES}${path.delimiter}${env.NODE_PATH}` : MW_NODE_MODULES;
  return {
    ...env,
    ...adapter.extraEnv,
    NODE_PATH: existingNodePath,
    TARGET_URL: adapter.baseURL.replace(/\/+$/, ''),
    BASE_URL: adapter.baseURL.replace(/\/+$/, ''),
    PLAYWRIGHT_TEST_BASE_URL: adapter.baseURL.replace(/\/+$/, ''),
    CI: 'true',
    ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
    ...extra,
  };
}

function walkPlaywrightSuites(suites, parentTitles = [], visitor, repeatIds) {
  if (!Array.isArray(suites)) return;
  for (const suite of suites) {
    const nextTitles = suite.title ? [...parentTitles, suite.title] : parentTitles;
    for (const spec of suite.specs || []) {
      const file = spec.file || suite.file || '';
      for (const [index, testObj] of (spec.tests || []).entries()) {
        visitor({
          id: index ? repeatIds?.[spec.id]?.[index] : spec.id,
          file,
          suiteTitles: nextTitles,
          title: spec.title || '',
          projectName: testObj.projectName || 'chromium',
          testObj,
        });
      }
    }
    walkPlaywrightSuites(suite.suites, nextTitles, visitor, repeatIds);
  }
}

function parsePlaywrightJsonReport(jsonFilePath, fallbackStdout = '', repeatIds) {
  const empty = {
    parsed: false,
    topLevelErrors: [],
    uniqueTotal: 0,
    uniquePassed: 0,
    failed: 0,
    timedOutTests: 0,
    interrupted: 0,
    skipped: 0,
    flaky: 0,
    byFile: {},
    sampleFailures: [],
  };

  let raw = '';
  if (jsonFilePath && fs.existsSync(jsonFilePath)) {
    try {
      raw = fs.readFileSync(jsonFilePath, 'utf8');
    } catch {}
  }
  if (!raw && fallbackStdout) {
    raw = fallbackStdout;
  }
  if (!raw) return empty;

  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    const startIdx = raw.indexOf('{');
    const endIdx = raw.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        json = JSON.parse(raw.slice(startIdx, endIdx + 1));
      } catch {
        return empty;
      }
    }
  }

  if (!json || !Array.isArray(json.suites)) {
    return empty;
  }

  const topLevelErrors = Array.isArray(json.errors) ? json.errors : [];
  const seenKeys = new Map();
  let invalidOutcomes = 0;
  const byFile = {};
  const sampleFailures = [];

  walkPlaywrightSuites(json.suites, [], ({ id, file, title, testObj }) => {
    // Playwright assigns a separate ID to each repeat, even for identical titles.
    const key = id;
    const results = Array.isArray(testObj.results) ? testObj.results : [];
    const finalRes = results[results.length - 1] || null;
    const status = finalRes?.status || testObj.status || 'unknown';
    const durationMs = typeof finalRes?.duration === 'number' ? finalRes.duration : 0;

    const start = Date.parse(finalRes?.startTime);
    if (!key || seenKeys.has(key) || results.length !== 1 || finalRes?.retry !== 0 ||
        testObj.status !== 'expected' || testObj.expectedStatus !== 'passed' ||
        finalRes?.errors?.length || !Number.isFinite(start) ||
        !Number.isFinite(finalRes?.duration) || durationMs < 0) invalidOutcomes++;
    if (!seenKeys.has(key)) {
      seenKeys.set(key, { file, title, status, durationMs, outcome: testObj.status || status, finalRes });
      byFile[file] = (byFile[file] || 0) + 1;
    }
  }, repeatIds);

  let uniquePassed = 0;
  let failed = 0;
  let timedOutTests = 0;
  let interrupted = 0;
  let skipped = 0;
  let flaky = 0;
  const durationsMs = [];

  for (const entry of seenKeys.values()) {
    if (entry.outcome === 'flaky') flaky++;
    if (entry.status === 'passed') {
      uniquePassed++;
      durationsMs.push(entry.durationMs);
    } else if (entry.status === 'skipped') {
      skipped++;
    } else if (entry.status === 'timedOut') {
      timedOutTests++;
      failed++;
      if (sampleFailures.length < 5) {
        sampleFailures.push(`${entry.file} :: ${entry.title} (timedOut)`);
      }
    } else if (entry.status === 'interrupted') {
      interrupted++;
      failed++;
      if (sampleFailures.length < 5) {
        sampleFailures.push(`${entry.file} :: ${entry.title} (interrupted)`);
      }
    } else {
      failed++;
      if (sampleFailures.length < 5) {
        const msg = entry.finalRes?.error?.message?.split('\n')[0] || entry.status;
        sampleFailures.push(`${entry.file} :: ${entry.title} (${msg.slice(0, 140)})`);
      }
    }
  }

  return {
    parsed: true,
    ids: [...seenKeys.keys()].sort(),
    stats: json.stats,
    invalidOutcomes,
    attempts: new Map(Array.from(seenKeys, ([id, entry]) => [id, entry.finalRes])),
    topLevelErrors,
    uniqueTotal: seenKeys.size,
    uniquePassed,
    failed,
    timedOutTests,
    interrupted,
    skipped,
    flaky,
    playwrightTiming: durationSummary(durationsMs),
    byFile,
    sampleFailures,
  };
}

function parsePlainTextListOutput(stdout) {
  const byFile = {};
  let uniqueTotal = 0;
  const seen = new Set();
  for (const rawLine of String(stdout || '').split('\n')) {
    const m = rawLine.match(/^\s*(?:\[[^\]]+\]\s*[›>]\s*)?(.+?):(\d+):(\d+)\s*[›>]\s*(.+)$/);
    if (!m) continue;
    const file = m[1].trim();
    const key = `${file}:${m[2]}:${m[3]}:${m[4].trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueTotal++;
    byFile[file] = (byFile[file] || 0) + 1;
  }
  return {
    parsed: uniqueTotal > 0,
    uniqueTotal,
    byFile,
    passed: 0,
    failed: 0,
    skipped: 0,
    timedOutTests: 0,
    interrupted: 0,
    flaky: 0,
    sampleFailures: [],
  };
}

function listTests(adapter, chromeBin, extraPwArgs, outDir, label) {
  const listJsonPath = path.join(outDir, `list-${label}.json`);
  const repeated = extraPwArgs.some(arg => /^--repeat-each=/.test(arg) && arg !== '--repeat-each=1');
  try { fs.unlinkSync(listJsonPath); } catch {}
  const args = [
    STOCK_PW_CLI,
    'test',
    '-c', adapter.configPath,
    '--list',
    repeated ? `--reporter=json,${path.join(__dirname, 'repeat-ids.cjs')}` : '--reporter=json',
    ...extraPwArgs,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: adapter.testCwd,
    env: buildCleanEnv(adapter, chromeBin, { PLAYWRIGHT_JSON_OUTPUT_FILE: listJsonPath }),
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `Playwright --list (${label}) exited ${res.status}:\n${(res.stderr || res.stdout || '').slice(-2000)}`,
    );
  }
  const repeatIds = repeated ? JSON.parse(fs.readFileSync(`${listJsonPath}.ids`, 'utf8')) : undefined;
  const parsed = parsePlaywrightJsonReport(listJsonPath, res.stdout, repeatIds);
  if (parsed.parsed && parsed.uniqueTotal > 0) {
    return { ...parsed, repeatIds };
  }
  const textParsed = parsePlainTextListOutput(res.stdout);
  if (textParsed.parsed && textParsed.uniqueTotal > 0) {
    return textParsed;
  }
  throw new Error(`Playwright --list (${label}) discovered 0 tests. Output:\n${(res.stdout || '').slice(-1500)}`);
}

function toExactPlaywrightFileFilter(fileRelFromTestDir) {
  const posix = String(fileRelFromTestDir).replace(/\\/g, '/').replace(/^\.\//, '');
  const escaped = posix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:^|/)${escaped}$`;
}

function discoverSuiteSubset(adapter, chromeBin, opts, outDir) {
  // User-specified filter
  if (opts.specFilter && opts.specFilter.toUpperCase() !== 'ALL') {
    let pwFilterArgs;
    if (opts.specFilter.startsWith('grep:')) {
      pwFilterArgs = ['--grep', opts.specFilter.slice('grep:'.length).trim()];
    } else {
      pwFilterArgs = opts.specFilter.split(/[\s,]+/).filter(Boolean);
    }
    const listed = listTests(adapter, chromeBin, pwFilterArgs, outDir, 'filtered');
    return {
      mode: 'user-filter',
      filterDescription: opts.specFilter,
      pwArgs: pwFilterArgs,
      selectedFiles: Object.keys(listed.byFile).sort(),
      expectedUniqueTests: listed.uniqueTotal,
      totalAvailableTests: listed.uniqueTotal,
    };
  }

  // Full discovery first
  const fullList = listTests(adapter, chromeBin, [], outDir, 'full');
  const allFiles = Object.entries(fullList.byFile)
    .map(([file, count]) => ({ file, count }))
    .filter(({ file }) => opts.specFilter.toUpperCase() === 'ALL' || !adapter.defaultExcludePatterns.some((re) => re.test(file)))
    .sort((a, b) => a.file.localeCompare(b.file));

  const totalAvailableTests = allFiles.reduce((acc, f) => acc + f.count, 0);

  if (opts.specFilter.toUpperCase() === 'ALL' || opts.maxDefaultTests <= 0 || totalAvailableTests <= opts.maxDefaultTests) {
    const selectedFiles = allFiles.map((f) => f.file);
    const pwArgs = selectedFiles.map(toExactPlaywrightFileFilter);
    const listed = listTests(adapter, chromeBin, pwArgs, outDir, 'selected-all');
    return {
      mode: opts.specFilter.toUpperCase() === 'ALL' ? 'all' : 'full-fit',
      filterDescription: opts.specFilter.toUpperCase() === 'ALL' ? 'ALL' : `all (${listed.uniqueTotal} tests)`,
      pwArgs,
      selectedFiles,
      expectedUniqueTests: listed.uniqueTotal,
      totalAvailableTests,
    };
  }

  // Select complete spec files deterministically up to ~maxDefaultTests,
  // preferring files with <= 16 tests first so concurrency spreads across multiple specs cleanly.
  const ordered = [
    ...allFiles.filter((f) => f.count >= 2 && f.count <= 16),
    ...allFiles.filter((f) => f.count === 1),
    ...allFiles.filter((f) => f.count > 16),
  ];

  const picked = [];
  let sum = 0;
  for (const item of ordered) {
    if (sum >= opts.maxDefaultTests) break;
    // Allow slight overshoot (up to +12 tests) rather than skipping a modest file, unless already near cap
    if (sum > 0 && sum + item.count > opts.maxDefaultTests + 12 && sum >= Math.floor(opts.maxDefaultTests * 0.7)) {
      continue;
    }
    picked.push(item.file);
    sum += item.count;
  }
  if (picked.length === 0 && allFiles.length > 0) {
    picked.push(allFiles[0].file);
  }
  picked.sort();

  const pwArgs = picked.map(toExactPlaywrightFileFilter);
  const listed = listTests(adapter, chromeBin, pwArgs, outDir, 'selected-subset');
  return {
    mode: 'default-representative-subset',
    filterDescription: `${picked.length} spec file(s) (${listed.uniqueTotal}/${totalAvailableTests} tests)`,
    pwArgs,
    selectedFiles: picked,
    expectedUniqueTests: listed.uniqueTotal,
    totalAvailableTests,
  };
}

function classifyCmdline(cmd) {
  const s = String(cmd || '');
  if (!s) return 'other';
  if (s.includes('--type=renderer')) return 'renderer';
  if (s.includes('--type=gpu-process')) return 'gpu';
  if (s.includes('--type=utility') || s.includes('--type=zygote')) return 'utility';
  if (s.includes('chrome-headless-shell') || s.includes('headless_shell') || /(?:^|\/)chrome(?:\s|$)/.test(s)) {
    return 'browser';
  }
  if (/(?:^|\/)node(?:\s|$)/.test(s)) return 'node';
  return 'other';
}

class ProcessTreeTracker {
  constructor(rootPid) {
    this.rootPid = rootPid;
    this.knownTreePids = new Set([rootPid]);
    this.roleCache = new Map();
    this.cpuSamples = new Map();
    this.peakPssMiB = 0;
    this.peakRssMiB = 0;
    this.sampledPeakCgroupMiB = null;
    this.peakProcs = 0;
    this.peakRenderers = 0;
    this.peakBrowsers = 0;
    this.peakNodeProcs = 0;
    this.peakRolePssMiB = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };
    this.samples = 0;
  }

  sample() {
    this.samples++;
    // memory.peak spans all ABBA arms. Sample current usage per arm instead,
    // including the harness and charged file cache, without walking smaps.
    if (candidate && process.env.BENCH_CGROUP) {
      const current = Number(benchStat('memory.current')) / (1024 ** 2);
      this.sampledPeakCgroupMiB = Math.max(this.sampledPeakCgroupMiB ?? 0, current);
    }
    let entries;
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return;
    }

    const children = new Map();
    const statMap = new Map();

    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = st.lastIndexOf(')');
        if (rp < 0) continue;
        const fields = st.slice(rp + 2).split(' ');
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        statMap.set(pid, { ppid, pgrp, ticks: Number(fields[11]) + Number(fields[12]), start: fields[19] });
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid).push(pid);
      } catch {}
    }

    const aliveTree = new Set();
    const queue = [];
    const enqueue = (p) => {
      if (statMap.has(p) && !aliveTree.has(p)) {
        aliveTree.add(p);
        queue.push(p);
      }
    };

    enqueue(this.rootPid);
    for (const p of this.knownTreePids) enqueue(p);
    for (const [p, st] of statMap.entries()) {
      if (st.pgrp === this.rootPid) enqueue(p);
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const c of children.get(cur) || []) enqueue(c);
    }

    let totalPssKb = 0;
    let totalRssKb = 0;
    const roleCounts = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };
    const rolePssKb = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };

    for (const pid of aliveTree) {
      this.knownTreePids.add(pid);
      let role = this.roleCache.get(pid);
      // A freshly forked renderer briefly retains the zygote's command line.
      if (!role || role === 'utility') {
        try {
          const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          role = classifyCmdline(cmd);
          if (cmd.trim()) this.roleCache.set(pid, role);
        } catch {
          role = 'other';
        }
      }
      roleCounts[role] = (roleCounts[role] || 0) + 1;
      if (probe) {
        const { ticks, start } = statMap.get(pid);
        this.cpuSamples.set(`${pid}:${start}`, { role, ticks });
      }

      // Reading smaps_rollup walks page tables and can consume a full CPU.
      if (skipPss) continue;
      let pssKb = 0;
      let rssKb = 0;
      try {
        const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const mPss = rollup.match(/^Pss:\s+(\d+)/m);
        const mRss = rollup.match(/^Rss:\s+(\d+)/m);
        if (mPss) pssKb = Number(mPss[1]);
        if (mRss) rssKb = Number(mRss[1]);
      } catch {
        try {
          const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
          const mVm = status.match(/^VmRSS:\s+(\d+)/m);
          if (mVm) {
            rssKb = Number(mVm[1]);
            pssKb = rssKb;
          }
        } catch {}
      }
      totalPssKb += pssKb;
      totalRssKb += rssKb;
      rolePssKb[role] = (rolePssKb[role] || 0) + pssKb;
    }

    const pssMiB = Math.round(totalPssKb / 1024);
    const rssMiB = Math.round(totalRssKb / 1024);
    if (pssMiB > this.peakPssMiB) {
      this.peakPssMiB = pssMiB;
      for (const k of Object.keys(this.peakRolePssMiB)) {
        this.peakRolePssMiB[k] = Math.round((rolePssKb[k] || 0) / 1024);
      }
    }
    if (rssMiB > this.peakRssMiB) this.peakRssMiB = rssMiB;
    if (aliveTree.size > this.peakProcs) this.peakProcs = aliveTree.size;
    if (roleCounts.renderer > this.peakRenderers) this.peakRenderers = roleCounts.renderer;
    if (roleCounts.browser > this.peakBrowsers) this.peakBrowsers = roleCounts.browser;
    if (roleCounts.node > this.peakNodeProcs) this.peakNodeProcs = roleCounts.node;
  }

  // Last observed CPU per process is a lower bound: a renderer can exit
  // between samples. cgroup usage includes those tails and the sampler.
  cpuByRole() {
    const seconds = {};
    for (const { role, ticks } of this.cpuSamples.values())
      seconds[role] = (seconds[role] ?? 0) + ticks / clockTicks;
    return seconds;
  }

  summary() {
    return {
      samples: this.samples,
      sampledPeakCgroupMiB: this.sampledPeakCgroupMiB,
      peakPssMiB: skipPss ? null : this.peakPssMiB,
      peakRssMiB: skipPss ? null : this.peakRssMiB,
      peakProcs: this.peakProcs,
      peakRenderers: this.peakRenderers,
      peakBrowsers: this.peakBrowsers,
      peakNodeProcs: this.peakNodeProcs,
      peakRolePssMiB: skipPss ? null : { ...this.peakRolePssMiB },
    };
  }
}

async function fetchOriginStats(targetUrl) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${targetUrl}/__mw_stats`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (data && typeof data.assetRequests === 'number') {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

function killProcessGroup(pid) {
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
  }, 3000).unref();
}

async function runSingleSweepArm({
  arm,
  workers,
  adapter,
  chromeBin,
  suite,
  millwrightMode,
  perRunTimeoutSec,
  outDir,
  targetUrl,
}) {
  const safeArm = arm.replace(/[^a-z0-9_-]/gi, '_');
  const jsonReportPath = path.join(outDir, `report-${safeArm}-w${workers}.json`);
  const logPath = path.join(outDir, `run-${safeArm}-w${workers}.log`);
  const stepsPath = path.join(outDir, `steps-${safeArm}-w${workers}.json`);
  fs.rmSync(stepsPath, { force: true });
  try { fs.unlinkSync(jsonReportPath); } catch {}

  const variant = cpuSweep ? cpuVariants[arm] : {};
  let nodeArgs;
  if (arm === 'stock') {
    nodeArgs = [
      STOCK_PW_CLI,
      'test',
      '-c', adapter.configPath,
      `--workers=${workers}`,
      ...suite.pwArgs,
    ];
  } else {
    const mwCfg = MILLWRIGHT_MODES[millwrightMode];
    nodeArgs = [
      variant.bin ?? MILLWRIGHT_BIN,
      '--no-config',
      ...mwCfg.flags.filter(flag => !(arm === 'native-paint' && flag === '--lazy-paint') &&
        !((arm === 'direct' || variant.assetCache === false) && flag === '--asset-cache')),
      ...(arm === 'two-hosts' ? ['--node-hosts=2'] : []),
      ...(arm === 'four-roots' ? ['--browser-roots=4'] : []),
      ...(variant.cache ? ['--v8-code-cache'] : []),
      ...(variant.packed ? ['--pack-renderers', `--renderer-limit=${nativeFour ? 8 : 4}`, '--pack-origin-mode=rewrite'] : []),
      ...(variant.adaptive ? ['--adaptive'] : []),
      'test',
      '-c', adapter.configPath,
      `--workers=${workers}`,
      ...suite.pwArgs,
    ];
  }

  if (variant.pipe || variant.locator || variant.overlap)
    nodeArgs.unshift('--require', path.join(__dirname, 'protocol-experiment.cjs'));
  const traceDir = path.join(outDir, `cpu-${safeArm}-w${workers}`);
  if (cpuTrace) {
    if (!chromeBin) throw new Error('CPU tracing requires a Chromium executable');
    fs.mkdirSync(traceDir, { recursive: true });
    nodeArgs.unshift('--cpu-prof', `--cpu-prof-dir=${traceDir}`);
  }
  const fullStack = ['grafana', 'miniflux', 'spa-wait'].includes(adapter.id);
  const originBefore = fullStack ? null : await fetchOriginStats(targetUrl);
  const measured = Boolean(process.env.BENCH_CGROUP);
  const oomBefore = oomKills();
  let peakFd, peakBytes = 0;
  if (measured) {
    // Linux 6.12+ resets memory.peak for this open file description only.
    try {
      peakFd = fs.openSync(path.join(process.env.BENCH_CGROUP, 'memory.peak'), 'r+');
      fs.writeSync(peakFd, '0');
    } catch {
      if (nativeFour) throw Error('Cannot reset memory.peak');
      if (peakFd !== undefined) fs.closeSync(peakFd);
      peakFd = undefined;
    }
  }
  const stalls = probe ? pressure() : null;
  const samplerStart = process.cpuUsage();
  const cpuBefore = cpuUsec();
  const t0 = process.hrtime.bigint();
  let timedOut = false;
  let exitCode = null;
  let signal = null;
  let stdoutBuf = '';
  let stderrBuf = '';

  const pin = diagnose && arm !== 'four-cpu';
  // Keep the recorder outside the arm's OOM domain. Chromium can start
  // detached process groups, so clean the whole leaf before the next arm.
  const armGroup = measured && process.env.BENCH_ARM_CGROUP === '1';
  const command = pin ? ['taskset', '-c', '0,1', process.execPath, ...nodeArgs] : [process.execPath, ...nodeArgs];
  if (armGroup)
    command.unshift('bash', '-ec', 'echo $$ | sudo tee "$BENCH_CGROUP/cgroup.procs" >/dev/null; exec "$@"', 'arm');
  const child = spawn(command[0], command.slice(1), {
    cwd: adapter.testCwd,
    env: buildCleanEnv(adapter, chromeBin, {
      // Keep isolated sweep arms and their legacy controls comparable.
      ...(cpuSweep ? { MILLWRIGHT_MEGA_STACK: variant.shipping ? '1' : '0' } : {}),
      ...variant.env,
      ...(variant.env?.MILLWRIGHT_PACK_ZERO_CHURN && adapter.id === 'grafana' ? {
        MILLWRIGHT_PACK_MANIFEST: '/tmp/tunnel-handoff/build.sha256',
        MILLWRIGHT_PACK_MANIFEST_ORIGIN: new URL(targetUrl).origin,
        // Grafana 11.4.0 runtime.4cca0eee7c58070d5f08.js, reviewed webpack d.src=a loader.
        MILLWRIGHT_PACK_LOADER_SHA256: '05b816d43bb490885c2f7ff0fb20ac601f6ddb6ac8b486ab1be20ef9ceefcf9d',
      } : {}),
      ...(variant.packed && adapter.id === 'spa-wait' ? {
        MILLWRIGHT_WAVE0_PACE: '1', MILLWRIGHT_PACK_ADMIT_MS: '10', MILLWRIGHT_PACK_WAVE_ONLY: '0', CHECK_PACK: '1',
      } : {}),
      // This pinned Lexical entry only compares import.meta.url against WorkerUrl.
      // The separate factory chunk computing WorkerUrl must stay document-local.
      ...(variant.env?.MILLWRIGHT_PACK_V8CC && adapter.id === 'lexical' ? {
        MILLWRIGHT_PACK_REVIEWED_SHA256: '266045bfeec91f39add6d336f6bb61f538fd26206a008d5132bb7b9c3aa55a3a',
      } : {}),
      ...(variant.chromium ? { MILLWRIGHT_EXPERIMENT_CHROMIUM: variant.chromium } : {}),
      ...(variant.preseed ? {
        MILLWRIGHT_V8_PRESEED_URL: adapter.id === 'lexical' ? 'http://localhost:4000/' : targetUrl,
      } : {}),
      ...(variant.httpsCache && targetUrl.startsWith('https:') ?
        { MILLWRIGHT_HTTPS_CACHE_ORIGIN: new URL(targetUrl).origin } : {}),
      BENCH_CHROME_ARGS: JSON.stringify(variant.flags ?? []),
      BENCH_CLI_SRC: path.resolve(path.dirname(variant.bin ?? MILLWRIGHT_BIN), '../src'),
      PLAYWRIGHT_JSON_OUTPUT_FILE: jsonReportPath,
      ...(variant.pipe ? { BENCH_PIPE: variant.pipe } : {}),
      ...(variant.codecProfile ? { BENCH_CODEC_PROFILE: '1' } : {}),
      ...(variant.locator ? { BENCH_LOCATOR: '1' } : {}),
      ...(variant.overlap ? { BENCH_WINDOW: '1' } : {}),
      ...(variant.stacks ? { MILLWRIGHT_EXPERIMENT_STEP_STACKS: '1' } : {}),
      ...(variant.race ? { MILLWRIGHT_EXPERIMENT_RACE_STACKS: '1' } : {}),
      ...(variant.nodeFastpath ? { MILLWRIGHT_EXP_STACK_FASTPATH: '1', MILLWRIGHT_EXP_CHANNEL_FASTPATH: '1' } : {}),
      ...(variant.acf ? { NODE_OPTIONS: [variant.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS, acfFlag].filter(Boolean).join(' ') } : {}),
      ...(variant.noStream ? { MILLWRIGHT_EXPERIMENT_NO_STREAM: '1' } : {}),
      ...(cpuTrace ? {
        CHROME_BIN: path.join(__dirname, 'trace-chromium.sh'),
        BENCH_CHROMIUM: chromeBin,
        BENCH_TRACE_DIR: traceDir,
      } : {}),
      BENCH_STEPS: stepsPath,
    }),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tracker = new ProcessTreeTracker(child.pid);
  tracker.sample();
  const originMs = [];
  let probeRequest;
  function sampleOrigin() {
    if (probeRequest) return;
    const start = performance.now();
    probeRequest = fetchOriginStats(targetUrl).then(stats => {
      originMs.push(stats ? round(performance.now() - start, 2) : null);
      probeRequest = null;
    });
  }
  const originTimer = probe && !fullStack ? setInterval(sampleOrigin, 1000) : null;
  if (originTimer) sampleOrigin();

  child.stdout.on('data', (chunk) => {
    if (stdoutBuf.length < 4 * 1024 * 1024) stdoutBuf += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 1 * 1024 * 1024) stderrBuf += chunk.toString('utf8');
  });

  let peakGroupBytes = 0;
  const sampler = setInterval(() => {
    tracker.sample();
    if (measured)
      peakGroupBytes = Math.max(peakGroupBytes, Number(benchStat('memory.current')));
  }, SAMPLE_INTERVAL_MS);
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child.pid);
  }, perRunTimeoutSec * 1000);

  await new Promise((resolve) => {
    child.on('exit', (code, sig) => {
      exitCode = code;
      signal = sig;
      resolve();
    });
    child.on('error', (err) => {
      stderrBuf += `\n[spawn error] ${err.message}\n`;
      exitCode = 1;
      resolve();
    });
  });

  clearInterval(sampler);
  clearInterval(originTimer);
  clearTimeout(timeoutTimer);
  // Ensure no stragglers remain in the child's process group
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  if (armGroup) fs.writeFileSync(path.join(process.env.BENCH_CGROUP, 'cgroup.kill'), '1');

  const wallSec = round(Number(process.hrtime.bigint() - t0) / 1e9, 2);
  const cpuSec = cpuBefore === null ? null : (cpuUsec() - cpuBefore) / 1e6;
  const oomKillCount = oomBefore === null ? null : oomKills() - oomBefore;
  const meanCpuCores = cpuSec === null ? null : round(cpuSec / wallSec, 2);
  let diagnostics;
  if (probe) {
    const after = pressure();
    const sampler = process.cpuUsage(samplerStart);
    const sampledCpuSec = tracker.cpuByRole();
    await probeRequest;
    diagnostics = {
      peakGroupBytes: peakGroupBytes || null,
      originMs,
      coordinator: readJsonSafe(stepsPath),
      sampledCpuSec,
      nodeCpuSec: sampledCpuSec.node ?? 0,
      samplerCpuSec: (sampler.user + sampler.system) / 1e6,
      workloadCpuSec: cpuSec === null ? null : cpuSec - (sampler.user + sampler.system) / 1e6,
      // Fraction of wall time with at least one task stalled on each resource.
      pressurePct: Object.fromEntries(Object.entries(stalls).map(([resource, before]) =>
        [resource, before === null ? null : round((after[resource] - before) / 1e4 / wallSec, 2)])),
    };
  }
  if (peakFd !== undefined) {
    const buf = Buffer.alloc(64);
    const size = fs.readSync(peakFd, buf, 0, buf.length, 0);
    peakBytes = Number(buf.toString('utf8', 0, size));
    fs.closeSync(peakFd);
  }
  const originAfter = fullStack ? null : await fetchOriginStats(targetUrl);
  const originAssetFetches =
    originBefore && originAfter
      ? Math.max(0, originAfter.assetRequests - originBefore.assetRequests)
      : null;

  fs.writeFileSync(
    logPath,
    `# CMD: node ${nodeArgs.join(' ')}\n# EXIT: ${exitCode} SIGNAL: ${signal} TIMED_OUT: ${timedOut} WALL: ${wallSec}s\n\n=== STDERR ===\n${stderrBuf}\n\n=== STDOUT (tail 8KB) ===\n${stdoutBuf.slice(-8192)}\n`,
    'utf8',
  );

  const parsed = parsePlaywrightJsonReport(jsonReportPath, '', suite.repeatIds);
  const coordinator = probe ? diagnostics.coordinator : readJsonSafe(stepsPath);
  const mem = tracker.summary();

  const expected = suite.expectedUniqueTests * suite.repeatEach;
  const reasons = [];
  if (oomKillCount) reasons.push(`oom-kills=${oomKillCount}`);
  if (adapter.id === 'lexical') {
    if (diagnostics.coordinator?.cpus !== (nativeFour ? 4 : 2)) reasons.push('cpu-affinity-mismatch');
    if (!(originAssetFetches > 0)) reasons.push('no-remote-assets');
  }
  if (timedOut) reasons.push(`timeout>${perRunTimeoutSec}s`);
  if (variant.packed && (coordinator?.pack?.packed !== expected || coordinator.pack.isolated))
    reasons.push('packing-count-mismatch');
  if (protocolSweep && arm !== 'stock' && coordinator?.assetCache !== (variant.assetCache ?? true))
    reasons.push('asset-cache-mode-mismatch');
  if (signal) reasons.push(`signal=${signal}`);
  if (exitCode !== 0) reasons.push(`exit=${exitCode}`);
  if (variant.pipe === 'one-write' && !stderrBuf.includes('[protocol] single write')) reasons.push('missing-single-write');
  if (variant.pipe === 'cbor' && !stderrBuf.includes('[protocol] binary reply')) reasons.push('missing-binary-reply');
  if (variant.codecProfile) {
    const profiles = Array.from(stderrBuf.matchAll(/^\[codec\] (.+)$/gm), match => JSON.parse(match[1]));
    if (!profiles.length || profiles.some(p => !p.encode.calls || !p.decode.calls || !p.framing.calls)) {
      reasons.push('missing-codec-profile');
    } else {
      const totals = { encode: {}, framing: {}, decode: {} };
      for (const profile of profiles) {
        for (const [phase, metrics] of Object.entries(totals)) {
          for (const [key, value] of Object.entries(profile[phase]))
            metrics[key] = (metrics[key] ?? 0) + value;
        }
      }
      diagnostics.codec = totals;
    }
  }
  if (variant.locator && !stderrBuf.includes('[protocol] locator read')) reasons.push('missing-locator-read');
  if (variant.overlap && !stderrBuf.includes('[protocol] window overlap')) reasons.push('missing-window-overlap');
  let timing;
  try {
    if (coordinator?.tests?.length !== expected || !parsed.attempts) throw Error('missing-step-data');
    const { durationsMs, ...overlap } = measureWorkerTiming(coordinator.tests, parsed.attempts, workers);
    timing = { ...overlap, ...durationSummary(durationsMs) };
  } catch (error) {
    reasons.push(`timing=${error.message}`);
  }
  if (diagnose && diagnostics.coordinator?.cpus !== (pin ? 2 : 4)) reasons.push('cpu-affinity-mismatch');
  if (!parsed.parsed) reasons.push('json-parse-failed');
  if (parsed.parsed) {
    if (parsed.invalidOutcomes) reasons.push(`invalidOutcomes=${parsed.invalidOutcomes}`);
    if (parsed.ids.length !== expected || parsed.ids.some((id, i) => id !== suite.ids[i])) reasons.push('test-id-mismatch');
    const stats = parsed.stats;
    if (stats?.expected !== expected || stats.skipped !== 0 || stats.flaky !== 0 || stats.unexpected !== 0)
      reasons.push('stats-mismatch');
  }
  if (parsed.topLevelErrors.length > 0) reasons.push(`topErrors=${parsed.topLevelErrors.length}`);
  if (parsed.timedOutTests > 0) reasons.push(`timedOutTests=${parsed.timedOutTests}`);
  if (parsed.interrupted > 0) reasons.push(`interrupted=${parsed.interrupted}`);
  if (parsed.failed > 0) reasons.push(`failed=${parsed.failed}`);
  if (parsed.parsed && expected > 0 && parsed.uniquePassed !== expected) {
    reasons.push(`passed=${parsed.uniquePassed}/${expected}`);
  } else if (parsed.parsed && parsed.uniquePassed === 0) {
    reasons.push('zero-passed');
  }

  const strictPass = reasons.length === 0;
  const testsPerMin = strictPass && wallSec > 0 ? round((parsed.uniquePassed / wallSec) * 60, 1) : 0;
  const peakGiB = mem.peakPssMiB > 0 ? mem.peakPssMiB / 1024 : 0;
  const testsPerMinPerGiB = strictPass && peakGiB > 0 ? round(testsPerMin / peakGiB, 1) : null;
  const mibPerWorker = timing?.peakActive && peakGiB > 0 ? round(mem.peakPssMiB / timing.peakActive, 1) : null;

  const row = {
    arm,
    armLabel: arm === 'millwright' ? MILLWRIGHT_MODES[millwrightMode].label : arm,
    workers,
    timingSource: timing ? 'worker-hooks' : null,
    playwrightTiming: parsed.playwrightTiming ?? null,
    peakActive: timing?.peakActive ?? null,
    meanActive: timing?.meanActive ?? null,
    medianActive: timing?.medianActive ?? null,
    peakMs: timing?.peakMs ?? null,
    spanMs: timing?.spanMs ?? null,
    meanCpuCores,
    cpuSec,
    ...(measured ? { oomKills: oomKillCount, peakBytes: peakFd === undefined ? peakGroupBytes : peakBytes, peakSource: peakFd === undefined ? 'memory.current (150ms)' : 'memory.peak' } : {}),
    diagnostics,
    strictPass,
    failureReason: reasons.join(', ') || null,
    exitCode,
    signal,
    timedOut,
    wallSec,
    expectedTests: expected,
    uniqueTotal: parsed.uniqueTotal,
    uniquePassed: parsed.uniquePassed,
    failed: parsed.failed,
    timedOutTests: parsed.timedOutTests,
    interrupted: parsed.interrupted,
    skipped: parsed.skipped,
    topLevelErrorsCount: parsed.topLevelErrors.length,
    p50Ms: timing?.p50Ms ?? null,
    p95Ms: timing?.p95Ms ?? null,
    maxMs: timing?.maxMs ?? null,
    meanMs: timing?.meanMs ?? null,
    testsPerMin,
    testsPerMinPerGiB,
    peakPssMiB: mem.peakPssMiB,
    sampledPeakCgroupMiB: mem.sampledPeakCgroupMiB,
    peakRssMiB: mem.peakRssMiB,
    mibPerWorker,
    peakProcs: mem.peakProcs,
    peakRenderers: mem.peakRenderers,
    peakBrowsers: mem.peakBrowsers,
    peakNodeProcs: mem.peakNodeProcs,
    peakRolePssMiB: mem.peakRolePssMiB,
    originAssetFetches,
    sampleFailures: parsed.sampleFailures,
  };

  console.log(
    `[bench] arm=${arm} W=${workers} pass=${strictPass} (${parsed.uniquePassed}/${expected}) wall=${wallSec}s ` +
      `p50=${row.p50Ms ?? 'n/a'} p95=${row.p95Ms ?? 'n/a'} (worker hooks, ms) ` +
      (skipPss ? 'pss=off ' : `pss=${mem.peakPssMiB}MiB (${mibPerWorker ?? '—'}MiB/W) `) +
      `procs=${mem.peakProcs} renderers=${mem.peakRenderers}` +
      (originAssetFetches !== null ? ` originAssets=${originAssetFetches}` : '') +
      (reasons.length ? ` REASON=[${reasons.join(', ')}]` : ''),
  );
  return row;
}

function runMillwrightProfiler({ adapter, chromeBin, suite, sampleWorkers, live, outDir }) {
  const modeName = live ? 'live' : 'static';
  const args = [
    MILLWRIGHT_BIN,
    'profile',
    ...(live ? [`--sample-workers=${sampleWorkers}`] : ['--static-only']),
    '--json',
    '--',
    '-c', adapter.configPath,
    ...suite.pwArgs,
  ];
  console.log(`[profile] Running millwright profile (${modeName})...`);
  const res = spawnSync(process.execPath, args, {
    cwd: adapter.testCwd,
    env: buildCleanEnv(adapter, chromeBin),
    encoding: 'utf8',
    timeout: live ? 150_000 : 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  const logFile = path.join(outDir, `millwright-profile-${modeName}.json`);
  let report = null;
  if (res.stdout) {
    try {
      const start = res.stdout.indexOf('{');
      const end = res.stdout.lastIndexOf('}');
      if (start >= 0 && end > start) {
        report = JSON.parse(res.stdout.slice(start, end + 1));
      }
    } catch {}
  }
  if (report) {
    fs.writeFileSync(logFile, JSON.stringify(report, null, 2), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(outDir, `millwright-profile-${modeName}.log`),
      `EXIT=${res.status}\nSTDOUT:\n${res.stdout || ''}\nSTDERR:\n${res.stderr || ''}\n`,
      'utf8',
    );
  }
  return {
    ok: res.status === 0 && report !== null,
    exitCode: res.status,
    report,
    stderrTail: (res.stderr || '').slice(-600),
  };
}

function computeStarvationAndHeadlines(rows) {
  const stockRows = rows.filter((r) => r.arm === 'stock');
  const mwRows = rows.filter((r) => r.arm === 'millwright');

  const stockBaseline =
    stockRows.find((r) => r.strictPass) ||
    null;

  const baseP50 = stockBaseline?.p50Ms || 0;
  const baseP95 = stockBaseline?.p95Ms || 0;

  for (const r of rows) {
    r.p50Ratio = baseP50 > 0 && r.p50Ms > 0 ? round(r.p50Ms / baseP50, 2) : null;
    r.p95Ratio = baseP95 > 0 && r.p95Ms > 0 ? round(r.p95Ms / baseP95, 2) : null;
    r.comfortable = r.strictPass && baseP95 > 0 && r.p95Ms > 0 && r.p95Ms <= baseP95 * COMFORTABLE_P95_RATIO;
  }

  const summarizeArm = (armRows) => {
    const passed = armRows.filter((r) => r.strictPass);
    const measured = passed.filter(r => r.mibPerWorker !== null);
    const comfortable = armRows.filter((r) => r.comfortable);
    return {
      maxPassW: passed.length ? Math.max(...passed.map((r) => r.peakActive)) : 0,
      maxComfortableW: comfortable.length ? Math.max(...comfortable.map((r) => r.peakActive)) : 0,
      peakTestsPerMin: passed.length ? Math.max(...passed.map((r) => r.testsPerMin)) : 0,
      peakTestsPerMinPerGiB: measured.length ? Math.max(...measured.map((r) => r.testsPerMinPerGiB)) : null,
      minMiBPerWorker: measured.length ? Math.min(...measured.map((r) => r.mibPerWorker)) : null,
      bestPassRow: passed.length
        ? passed.reduce((best, cur) => (cur.testsPerMin > best.testsPerMin ? cur : best), passed[0])
        : null,
    };
  };

  const stockSummary = summarizeArm(stockRows);
  const mwSummary = summarizeArm(mwRows);

  // Highest W where BOTH stock and millwright passed 100%
  const sharedPassWs = stockRows
    .filter((s) => s.strictPass && mwRows.some((m) => m.workers === s.workers && m.strictPass))
    .map((s) => s.workers);
  const maxSharedPassW = sharedPassWs.length ? Math.max(...sharedPassWs) : null;

  let sharedComparison = null;
  if (maxSharedPassW !== null) {
    const s = stockRows.find((r) => r.workers === maxSharedPassW);
    const m = mwRows.find((r) => r.workers === maxSharedPassW);
    sharedComparison = {
      workers: maxSharedPassW,
      pssReductionPct: s.peakPssMiB > 0 ? round(((s.peakPssMiB - m.peakPssMiB) / s.peakPssMiB) * 100, 1) : null,
      wallSpeedupX: m.wallSec > 0 ? round(s.wallSec / m.wallSec, 2) : null,
      densityGainX: s.testsPerMinPerGiB > 0 ? round(m.testsPerMinPerGiB / s.testsPerMinPerGiB, 2) : null,
      stockPssMiB: s.peakPssMiB,
      mwPssMiB: m.peakPssMiB,
      stockProcs: s.peakProcs,
      mwProcs: m.peakProcs,
      stockRenderers: s.peakRenderers,
      mwRenderers: m.peakRenderers,
    };
  }

  return {
    stockBaseline: stockBaseline
      ? { workers: stockBaseline.workers, p50Ms: stockBaseline.p50Ms, p95Ms: stockBaseline.p95Ms }
      : null,
    stock: stockSummary,
    millwright: mwSummary,
    sharedComparison,
  };
}

function formatRatio(val) {
  if (val === null || val === undefined) return '—';
  return `${val.toFixed(2)}×`;
}

function buildMarkdownSummary(payload) {
  const { meta, suite, headlines, rows, profiler } = payload;
  const lines = [];

  if (meta.tunnelMode === 'local') {
    lines.push(`## Local ${meta.targetApp} — ${candidate?.name ?? 'sweep'}`,
      `Loopback ${meta.targetUrlProtocol.toUpperCase()} origin. Screening only; no capacity inference.`,
      ...(meta.cpuTrace ? ['CPU traces enabled for attribution only.'] : []), '');
    for (const r of rows)
      lines.push(`- ${r.arm} W=${r.workers}: ${r.strictPass ? 'PASS' : r.failureReason}, ${r.wallSec}s, p95 ${r.p95Ms} ms`);
    return lines.join('\n') + '\n';
  }
  lines.push(`## Millwright Two-Runner OSS Concurrency Benchmark — \`${meta.targetApp}\``);
  lines.push('');
  lines.push(
    `- **Target App:** \`${meta.targetApp}\` (\`${meta.repoUrl}\` @ \`${meta.appGit.sha}\`)` +
      ` | **Suite:** ${suite.filterDescription} (${suite.expectedUniqueTests} unique tests × ${suite.repeatEach} repetitions)`,
  );
  lines.push(
    `- **Topology:** Dedicated App Host (Job 1) ➔ \`${meta.tunnelMode}\` tunnel (\`${meta.targetUrlProtocol.toUpperCase()}\`) ➔ Dedicated Bench Runner (Job 2: \`${meta.runner.vcpus} vCPU / ${meta.runner.totalMemGiB} GiB RAM\`, Node \`${meta.runner.nodeVersion}\`)`,
  );
  lines.push(
    `- **Playwright Parity:** Repo originally pinned \`${meta.originalPlaywrightVersions.map((x) => x.version).join(', ') || 'n/a'}\` → both Stock & Millwright pinned identically to \`@playwright/test@${meta.pinnedPlaywrightVersion}\` + same Chromium binary (\`${meta.chromeBin ? path.basename(meta.chromeBin) : 'default'}\`)`,
  );
  lines.push(
    `- **Millwright Mode:** \`${meta.millwrightMode}\` (\`${MILLWRIGHT_MODES[meta.millwrightMode].description}\`)`,
  );

  lines.push('', 'Latency and overlap use worker timestamps from Before Hooks through After Hooks. Original Playwright durations are separate in playwrightTiming.');
  if (meta.cpuVariants?.['cbor-profile'])
    lines.push('', 'cbor-profile includes CPU instrumentation. Use only for codec attribution.');
  if (meta.cpuVariants?.direct)
    lines.push('', 'The direct arm disables the Millwright asset proxy. It uses the same remote host and tunnel as stock.');
  if (meta.cpuTrace) lines.push('', 'CPU profiling enabled. Use the traces for attribution, not capacity or timing comparisons.');
  if (meta.targetApp === 'lexical') {
    lines.push('', 'Lexical compatibility comparison: localhost:4000 forwards to the app host. No capacity inference.',
      'CI slowMo: 50 ms.', '');
    for (const row of rows) {
      lines.push(`- ${row.arm}: ${row.strictPass ? 'PASS' : 'FAIL'} ${row.uniquePassed}/${row.expectedTests}; ` +
        `workers/peak/mean: ${row.workers}/${row.peakActive ?? '—'}/${row.meanActive ?? '—'}; ` +
        `p95: ${row.p95Ms ?? '—'} ms; origin assets: ${row.originAssetFetches ?? 'unknown'} ${row.failureReason ?? ''}`);
    }
    return lines.join('\n') + '\n';
  }
  if (meta.tunnelMode === 'cloudflared' || meta.targetUrlProtocol === 'https') {
    lines.push(
      `- **HTTPS:** Only opted-in cache origins and registered packed aliases terminate TLS locally. Other CONNECT requests tunnel unchanged.`,
    );
  }
  lines.push('');

  // Headline capacity table
  lines.push('### Headline Comfortable Concurrency Capacity');
  lines.push('');
  lines.push(
    '| Metric | Stock Playwright | Millwright (`' + meta.millwrightMode + '`) |',
  );
  lines.push('|---|---:|---:|');
  lines.push(
    `| **Max 100%-Pass Concurrency (\`W\`)** | ${headlines.stock.maxPassW || '—'} | **${headlines.millwright.maxPassW || '—'}** |`,
  );
  lines.push(
    `| **Max Comfortable \`W\` (100% pass & \`p95 ≤ ${COMFORTABLE_P95_RATIO.toFixed(1)}×\` stock base)** | ${headlines.stock.maxComfortableW || '—'} | **${headlines.millwright.maxComfortableW || '—'}** |`,
  );
  lines.push(
    `| **Peak Throughput (Tests/min)** | ${headlines.stock.peakTestsPerMin ? headlines.stock.peakTestsPerMin.toFixed(1) : '—'} | **${headlines.millwright.peakTestsPerMin ? headlines.millwright.peakTestsPerMin.toFixed(1) : '—'}** |`,
  );
  lines.push(
    `| **Peak Concurrency Density (Tests/min / GiB)** | ${headlines.stock.peakTestsPerMinPerGiB ? headlines.stock.peakTestsPerMinPerGiB.toFixed(1) : '—'} | **${headlines.millwright.peakTestsPerMinPerGiB ? headlines.millwright.peakTestsPerMinPerGiB.toFixed(1) : '—'}** |`,
  );
  lines.push(
    `| **Lowest Memory per Worker (MiB/W)** | ${headlines.stock.minMiBPerWorker !== null ? headlines.stock.minMiBPerWorker.toFixed(1) : '—'} | **${headlines.millwright.minMiBPerWorker !== null ? headlines.millwright.minMiBPerWorker.toFixed(1) : '—'}** |`,
  );
  lines.push('');

  if (headlines.sharedComparison) {
    const sc = headlines.sharedComparison;
    lines.push(
      `> **Head-to-Head at highest shared passing concurrency (\`W=${sc.workers}\`):** ` +
        (sc.pssReductionPct === null ? '' : `Peak PSS **${sc.stockPssMiB} MiB → ${sc.mwPssMiB} MiB** (${sc.pssReductionPct > 0 ? '-' : '+'}${Math.abs(sc.pssReductionPct)}%), `) +
        `Peak OS Procs **${sc.stockProcs} → ${sc.mwProcs}**, Peak Renderers **${sc.stockRenderers} → ${sc.mwRenderers}**, ` +
        `Wall Speedup **${formatRatio(sc.wallSpeedupX)}**, Concurrency Density **${formatRatio(sc.densityGainX)}**.`,
    );
    lines.push('');
  }

  // Full sweep table
  lines.push('### Concurrency Sweep Results');
  if (meta.protocolSweep) lines.push(`Protocol comparison: ${Object.keys(meta.cpuVariants).join(', ')}. Repeat-control repeats baseline Millwright.`);
  else if (meta.cpuSweep) lines.push('CPU comparison: stacks combines step and race optimizations; no-stream disables Chromium script streaming. Combined uses both with persistent V8 slots. Repeat-control repeats baseline Millwright.');
  if (meta.skipPss) lines.push('Timing run: process memory sampling disabled. No memory or density estimates.');
  if (diagnose) lines.push('All test processes use two CPUs except four-cpu. Each diagnostic changes one setting from millwright. Direct bypasses the asset proxy; repeat-control repeats millwright.');
  lines.push('W = requested / peak / time-weighted mean overlapping tests, including waits. Mean spans first start to last finish. Capacity and MiB/W use peak overlap.');
  if (headlines.stockBaseline) {
    lines.push(
      `Starvation baseline: Stock \`W=${headlines.stockBaseline.workers}\` (\`p50=${headlines.stockBaseline.p50Ms} ms\`, \`p95=${headlines.stockBaseline.p95Ms} ms\`).`,
    );
  }
  lines.push('');
  lines.push(
    '| Arm | W | Status | Pass/Exp | Wall (s) | Tests/min | Tests/min/GiB | p50 (ms) | p95 (ms) | p95 vs Base | Peak PSS (MiB) | MiB/W | Peak Procs | Peak Renderers | Origin Assets |',
  );
  lines.push(
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );

  for (const r of rows) {
    let statusBadge;
    if (r.strictPass && r.comfortable) statusBadge = 'PASS (comfy)';
    else if (r.strictPass) statusBadge = r.p95Ratio === null ? 'PASS (no baseline)' : 'PASS (starved)';
    else statusBadge = `FAIL (${r.failureReason || 'err'})`;

    const originCol = r.originAssetFetches !== null ? String(r.originAssetFetches) : '—';
    lines.push(
      `| ${r.armLabel} | ${r.workers}/${r.peakActive}/${r.meanActive ?? '—'} | ${statusBadge} | ${r.uniquePassed}/${r.expectedTests} | ${r.wallSec.toFixed(2)} | ${r.testsPerMin.toFixed(1)} | ${r.testsPerMinPerGiB?.toFixed(1) ?? '—'} | ${r.p50Ms} | ${r.p95Ms} | ${formatRatio(r.p95Ratio)} | ${r.peakPssMiB ?? '—'} | ${r.mibPerWorker?.toFixed(1) ?? '—'} | ${r.peakProcs} | ${r.peakRenderers} | ${originCol} |`,
    );
  }
  lines.push('');

  // Failure diagnostics (if any)
  const failedRows = rows.filter((r) => !r.strictPass);
  if (failedRows.length > 0) {
    lines.push('### Failure Diagnostics');
    for (const r of failedRows) {
      lines.push(`- **${r.armLabel} W=${r.workers}**: \`${r.failureReason}\``);
      for (const sample of r.sampleFailures || []) {
        lines.push(`  - ${sample}`);
      }
    }
    lines.push('');
  }

  // Profiler section
  if (profiler) {
    lines.push('### Millwright Workload Profiler Recommendation');
    const chosen = profiler.live?.report || profiler.static?.report || null;
    if (chosen) {
      const rec = chosen.recommendations || {};
      const compat = chosen.compatibility || {};
      const r2 = rec.runnerSizing?.runner2vcpu8gib;
      const r4 = rec.runnerSizing?.runner4vcpu16gib;
      const sample = chosen.sample || null;
      lines.push(
        `- **Audit Mode:** ${profiler.live?.ok ? 'Static + Live Sample' : 'Static-Only'}` +
          ` | **Spec Files Scanned:** ${compat.specFilesCount ?? 'n/a'}` +
          ` | **Packable Files:** ${compat.effectivePackablePct ?? compat.packableFilePct ?? 'n/a'}%` +
          ` | **Recommended Profile:** \`${rec.recommendedProfile || 'balanced'}\``,
      );
      if (r2 && r4) {
        lines.push(
          `- **Runner Sizing:** 2-vCPU/8 GiB ➔ up to **${r2.safeWorkers}w** (\`nodeHosts=${r2.nodeHosts}\`, bottleneck: \`${r2.bottleneck}\`, est. ~${r2.estimatedPeakMiB} MiB)` +
            ` | 4-vCPU/16 GiB ➔ up to **${r4.safeWorkers}w** (\`nodeHosts=${r4.nodeHosts}\`, bottleneck: \`${r4.bottleneck}\`, est. ~${r4.estimatedPeakMiB} MiB)`,
        );
      }
      if (sample) {
        lines.push(
          `- **Live Sample (${sample.sampleWorkers}w):** I/O wait **${sample.ioWaitPct}%**, Node CPU **${sample.nodeUtilPct}%**, Event-loop p95 **${sample.elP95Ms} ms**, Duration skew **${sample.durationSkew}×**` +
            (sample.assetCache ? `, Asset cache hit rate **${sample.assetCache.hitRatePct}%**` : ''),
        );
      }
      if (rec.fleetSizing?.guidance) {
        lines.push(`- **Fleet / Sharding Guidance:** ${rec.fleetSizing.guidance}`);
      }
      const recConfig = chosen.recommendedConfig || rec.recommendedConfig;
      if (recConfig) {
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify(recConfig, null, 2));
        lines.push('```');
      }
      const notes = [...(rec.reasons || []), ...(compat.notes || [])];
      if (notes.length > 0) {
        lines.push('');
        for (const note of notes.slice(0, 6)) {
          lines.push(`- ${note}`);
        }
      }
    } else {
      lines.push('- Profiler did not produce a JSON report (check workflow logs/artifacts for details).');
    }
    lines.push('');
  }

  return lines.join('\n') + '\n';
}

function comparisonArms(opts) {
  const selection = process.env.BENCH_PROTOCOL_CANDIDATES?.trim();
  if (candidate) {
    if (opts.tunnelMode !== 'local' || !protocolSweep || selection || opts.runProfile || opts.workersList.length !== 1)
      throw Error('ABBA requires a local single-worker-count protocol sweep without profiling or other candidates');
    const variant = candidate.variant ?? 'millwright';
    if (!Object.hasOwn(cpuVariants, variant) || ['stock', 'repeat-control'].includes(variant))
      throw Error(`Invalid candidate variant: ${variant}`);
    const bin = root => root ? path.resolve(root, 'packages/millwright/bin/millwright.mjs') : MILLWRIGHT_BIN;
    // Compare product modes against the shipping CLI, keeping isolated protocol sweeps opt-in.
    const shipping = ['millwright', 'v8cc-fast', 'v8cc-20ms', 'packed-https', 'semi32', 'st-bs-notf'].includes(variant);
    const control = { shipping, assetCache: process.env.BENCH_ASSET_CACHE === 'true', bin: bin(process.env.BENCH_CONTROL_ROOT) };
    if (process.env.BENCH_ORIGIN_PIN)
      control.flags = [`--ignore-certificate-errors-spki-list=${process.env.BENCH_ORIGIN_PIN}`];
    if (candidate.ref && !process.env.BENCH_CANDIDATE_ROOT) throw Error('Missing candidate checkout');
    const treatment = { ...control, ...cpuVariants[variant], flags: candidate.flags,
      env: { ...cpuVariants[variant].env, ...candidate.env },
      bin: candidate.ref ? bin(process.env.BENCH_CANDIDATE_ROOT) : control.bin };
    if (candidate.assetCache !== undefined) treatment.assetCache = candidate.assetCache;
    const paired = { 'control-1': control, 'treatment-1': treatment, 'treatment-2': treatment, 'control-2': control };
    Object.assign(cpuVariants, paired);
    return Object.keys(paired);
  }
  if (selection) {
    const candidates = selection.split(',').map(name => name.trim());
    if (protocolSweep && selection === 'packed-v8cc-pc,packed-v8cc-h2') return candidates;
    if (protocolSweep && candidates.includes('packed-v8cc-zero-churn')) {
      const controls = opts.targetApp === 'grafana' ? ['millwright', 'v8cc-20ms-pc'] : ['packed-v8cc-pc'];
      const arms = [...controls, 'packed-v8cc-zero-churn'];
      if (!process.env.BENCH_MAIN_BIN || candidates.join(',') !== arms.slice(controls[0] === 'millwright' ? 1 : 0).join(','))
        throw Error('Expected pinned main control and paired zero-churn candidates');
      for (const name of controls)
        cpuVariants[name] = { ...cpuVariants[name], ...(name === 'millwright' ? { shipping: true } : {}), bin: process.env.BENCH_MAIN_BIN };
      return arms;
    }
    // Native product comparisons use one shipping control and only the requested treatments.
    const stacked = candidates.every(name => ['v8cc-20ms', 'v8cc-20ms-pc', 'packed-v8cc', 'packed-v8cc-pc', 'semi32', 'st-bs-notf'].includes(name));
    if (protocolSweep && (stacked || (nativeFour && candidates.every(name => ['packed-https', 'v8cc-fast'].includes(name))))) {
      if (new Set(candidates).size !== candidates.length || opts.workersList.some(w => w > opts.stockMaxWorkers))
        throw Error('Expected distinct candidates and stock at every worker count');
      cpuVariants.millwright = { shipping: true, bin: process.env.BENCH_MAIN_BIN };
      cpuVariants['packed-https'] = { shipping: true, packed: true };
      return ['stock', 'millwright', ...candidates];
    }
    // Pair the standalone slot sweep with shipping defaults on both sides.
    if (protocolSweep && candidates.every(name => ['v8cc-fast', 'v8cc-20ms'].includes(name))) {
      for (const arm of ['millwright', 'repeat-control'])
        cpuVariants[arm] = { env: { MILLWRIGHT_MEGA_STACK: '1' } };
    }
    if (candidates.includes('packed-v8cc') && !candidates.includes('packed-https'))
      candidates.unshift('packed-https');
    if (candidates.includes('packed-https') && !candidates.includes('mega-stack'))
      candidates.unshift('mega-stack');
    const arms = ['stock', 'millwright', ...candidates, 'repeat-control'];
    if (!protocolSweep || new Set(arms).size !== arms.length || arms.some(name => !Object.hasOwn(cpuVariants, name)))
      throw Error(`Invalid protocol candidates: ${selection}. Select distinct experiments with protocol_sweep enabled.`);
    if (opts.workersList.some(w => w > opts.stockMaxWorkers))
      throw Error('Focused comparisons require a stock control at every worker count');
    return arms;
  }
  if (opts.targetApp === 'lexical' && !protocolSweep) return ['stock', 'millwright', 'stacks', 'repeat-control'];
  if (cpuSweep) return Object.keys(cpuVariants).filter(name =>
    !cpuVariants[name].codecProfile && !cpuVariants[name].httpsCache && !cpuVariants[name].focusedOnly && !cpuVariants[name].nodeFastpath && !cpuVariants[name].chromium && name !== 'direct');
  if (diagnose) return ['stock', 'millwright', 'four-cpu', 'native-paint', 'two-hosts', 'four-roots', 'direct', 'repeat-control'];
  return opts.comparePaint ? ['stock', 'native-paint', 'millwright'] : ['stock', 'millwright'];
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const arms = comparisonArms(opts);
  const lexical = opts.targetApp === 'lexical';
  const lexicalSmoke = lexical && !opts.specFilter;
  if (lexical) {
    if (!cpuSweep || !process.env.BENCH_CGROUP || !['cloudflared', 'local'].includes(opts.tunnelMode) ||
        opts.runProfile || opts.workersList.some(w => w > opts.stockMaxWorkers))
      throw Error('Lexical requires a CPU or protocol sweep, cloudflared or local, and a control at every worker count');
    if (lexicalSmoke) opts.specFilter = 'e2e/Clear\\.spec\\.mjs$';
  }
  const runner = getRunnerHardware();
  if (protocolSweep && (!['lexical', 'xyflow', 'miniflux', 'grafana', 'spa-wait'].includes(opts.targetApp) || process.env.BENCH_CPU_SWEEP === 'true'))
    throw new Error('Unsupported app or concurrent CPU sweep for protocol sweep');
  if (cpuSweep && (!probe || !skipPss || diagnose || opts.comparePaint || opts.millwrightMode !== 'default-virtual'))
    throw new Error('CPU sweep requires timing probes, default-virtual and no other comparisons');
  if (diagnose && (!probe || opts.millwrightMode !== 'default-virtual' || !process.env.BENCH_CGROUP))
    throw new Error('Diagnostic comparisons require probes, a cgroup and default-virtual mode');
  if (process.env.BENCH_CGROUP && (runner.vcpus !== (diagnose || nativeFour ? 4 : 2) || runner.totalMemGiB !== 8 ||
      (nativeFour && runner.cpuMax !== 'max 100000')))
    throw new Error(`Unexpected benchmark limits: ${JSON.stringify(runner)}`);
  fs.mkdirSync(opts.outDir, { recursive: true });

  if (!fs.existsSync(opts.appDir)) {
    throw new Error(`Target app directory does not exist: ${opts.appDir}`);
  }
  if (!fs.existsSync(STOCK_PW_CLI)) {
    throw new Error(`Stock Playwright CLI not found at ${STOCK_PW_CLI} (run npm ci in Millwright repo first)`);
  }
  if (!fs.existsSync(MILLWRIGHT_BIN)) {
    throw new Error(`Millwright binary not found at ${MILLWRIGHT_BIN}`);
  }

  const { resolveChromiumExecutable } = await import(
    path.join(REPO_ROOT, 'packages/millwright/src/browserPool.mjs')
  );
  const chromeBin = resolveChromiumExecutable() || '';

  const adapter = getAppAdapter(opts.targetApp, opts.appDir, opts.targetUrl);
  const image = adapter.id === 'grafana' ? process.env.GRAFANA_DIGEST || process.env.GRAFANA_IMAGE : process.env.MINIFLUX_VERSION;
  const appGit = ['miniflux', 'grafana'].includes(adapter.id)
    ? { sha: image || 'unknown', branch: 'official Docker image, curated specs' }
    : getGitHeadInfo(adapter.id === 'spa-wait' ? REPO_ROOT : opts.appDir);
  const originalPlaywrightVersions = detectOriginalPlaywrightVersions(adapter.playwrightPkgJsonPaths);
  const pinInfo = pinPlaywrightToMillwright(adapter);
  if (lexical) {
    appGit.sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: opts.appDir, encoding: 'utf8' }).stdout.trim();
    if (appGit.sha !== process.env.LEXICAL_REV || !chromeBin) throw Error('Lexical revision or shell mismatch');
    for (const dir of adapter.linkNodeModulesDirs) {
      for (const pkg of ['@playwright/test', 'playwright', 'playwright-core']) {
        const linked = fs.realpathSync(path.join(dir, pkg));
        if (linked !== fs.realpathSync(path.join(MW_NODE_MODULES, pkg)) ||
            readJsonSafe(path.join(linked, 'package.json'))?.version !== '1.62.1') throw Error(`Wrong ${pkg}`);
      }
    }
  }
  const patchedFiles = adapter.patchRepo();
  writeBenchmarkConfig(adapter, chromeBin);

  console.log(`[setup] targetApp=${opts.targetApp} (${appGit.sha}) targetUrl=${opts.targetUrl}`);
  console.log(
    `[setup] original Playwright: ${originalPlaywrightVersions.map((x) => `${path.basename(path.dirname(x.file))}:${x.version}`).join(', ') || 'none'} -> pinned @playwright/test@${pinInfo.pinnedVersion}`,
  );
  console.log(`[setup] chromeBin=${chromeBin || 'playwright-default'} patchedFiles=${patchedFiles.join(', ') || 'none'}`);

  // Quick reachability check against Job 1 tunnel URL
  const response = await fetch(adapter.id === 'grafana' ? `${opts.targetUrl}/api/health` : opts.targetUrl,
    { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new Error(`Target URL ${opts.targetUrl} returned HTTP ${response.status}`);
  }
  console.log(`[setup] Verified target URL reachable (HTTP ${response.status})`);

  // Discover exact test suite & subset
  const suite = discoverSuiteSubset(adapter, chromeBin, opts, opts.outDir);
  // Prime only the Node loader, before timing or contacting the app from any arm.
  if (cpuSweep && arms.some(arm => cpuVariants[arm].env?.MILLWRIGHT_PATCH_CACHE === '1')) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-warm-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { MILLWRIGHT_MEGA_STACK: '1', MILLWRIGHT_PATCH_CACHE: '1', NODE_COMPILE_CACHE: dir };
    const prime = spawnSync(process.execPath, ['-e',
      `require('./packages/millwright/src/patchLoader'); require('playwright-core')`],
      { cwd: REPO_ROOT, env: buildCleanEnv(adapter, chromeBin, env), encoding: 'utf8' });
    if (prime.status !== 0 || !fs.readdirSync(dir, { recursive: true }).some(f => f.endsWith('.mwpatch')))
      throw Error(`Patch cache warmup failed: ${prime.stderr}`);
    for (const arm of arms)
      if (cpuVariants[arm].env?.MILLWRIGHT_PATCH_CACHE === '1') cpuVariants[arm].env.NODE_COMPILE_CACHE = dir;
  }
  console.log(
    `[setup] Suite ready: ${suite.filterDescription} (expectedUniqueTests=${suite.expectedUniqueTests}, mode=${suite.mode})`,
  );

  // Run Millwright profiler (non-fatal)
  let profiler = null;
  if (opts.runProfile) {
    const staticProf = runMillwrightProfiler({
      adapter,
      chromeBin,
      suite,
      sampleWorkers: Math.min(4, opts.workersList[0]),
      live: false,
      outDir: opts.outDir,
    });
    let liveProf = null;
    if (opts.runLiveProfile) {
      liveProf = runMillwrightProfiler({
        adapter,
        chromeBin,
        suite,
        sampleWorkers: Math.min(4, opts.workersList[0]),
        live: true,
        outDir: opts.outDir,
      });
    }
    profiler = { static: staticProf, live: liveProf };
  }

  // Sweep Stock Playwright vs Millwright across workersList
  suite.repeatEach = opts.repeatEach;
  suite.pwArgs.unshift(`--repeat-each=${opts.repeatEach}`);
  const manifest = listTests(adapter, chromeBin, suite.pwArgs, opts.outDir, 'executions');
  if (!manifest.ids?.length || manifest.ids.length !== suite.expectedUniqueTests * opts.repeatEach)
    throw new Error('Playwright did not list a distinct ID for each expected execution');
  if (lexicalSmoke && suite.expectedUniqueTests !== 1) throw Error('Expected one Lexical Clear smoke test');
  suite.ids = manifest.ids;
  suite.repeatIds = manifest.repeatIds;
  const rows = [];
  for (const w of opts.workersList) {
    for (const arm of arms) {
      if (arm === 'stock' && w > opts.stockMaxWorkers) continue;
      const row = await runSingleSweepArm({
        arm, workers: w, adapter, chromeBin, suite,
        millwrightMode: opts.millwrightMode,
        perRunTimeoutSec: opts.perRunTimeoutSec,
        outDir: opts.outDir,
        targetUrl: opts.targetUrl,
      });
      rows.push(row);
      fs.appendFileSync(path.join(opts.outDir, 'progress.jsonl'), `${JSON.stringify(row)}\n`);
      if (!lexical && !protocolSweep) await sleep(COOLDOWN_MS);
    }
  }

  const headlines = computeStarvationAndHeadlines(rows);
  const payload = {
    timestamp: new Date().toISOString(),
    meta: {
      targetApp: opts.targetApp,
      candidate,
      repoUrl: adapter.repoUrl,
      appGit,
      tunnelMode: opts.tunnelMode,
      targetUrlProtocol: new URL(opts.targetUrl).protocol.replace(':', ''),
      workersList: opts.workersList,
      stockMaxWorkers: opts.stockMaxWorkers,
      comparePaint: opts.comparePaint,
      skipPss,
      cpuTrace,
      cpuSweep,
      protocolSweep,
      ...(cpuSweep ? { cpuVariants: Object.fromEntries(rows.map(({arm}) => [arm, cpuVariants[arm]])) } : {}),
      millwrightMode: opts.millwrightMode,
      millwrightFlags: MILLWRIGHT_MODES[opts.millwrightMode].flags,
      originalPlaywrightVersions,
      pinnedPlaywrightVersion: pinInfo.pinnedVersion,
      chromeBin,
      patchedFiles,
      runner,
    },
    suite,
    headlines,
    rows,
    profiler,
  };

  const resultsJsonPath = path.join(opts.outDir, 'results.json');
  const summaryMdPath = path.join(opts.outDir, 'summary.md');
  const summaryMd = buildMarkdownSummary(payload);

  fs.writeFileSync(resultsJsonPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.writeFileSync(summaryMdPath, summaryMd, 'utf8');

  console.log('\n' + summaryMd);

  if (opts.summaryFile) {
    fs.appendFileSync(opts.summaryFile, summaryMd, 'utf8');
    console.log(`[bench] Appended Markdown summary to ${opts.summaryFile}`);
  }
  console.log(`[bench] Wrote raw results JSON to ${resultsJsonPath}`);
  if (rows.some(row => !row.strictPass)) process.exitCode = 1;
}

main().catch((err) => {
  // Node fetch keeps DNS, socket and TLS failures in Error.cause.
  console.error('[oss-concurrency-bench] FATAL:', err);
  process.exitCode = 1;
});
