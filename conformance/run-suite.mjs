import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const millwrightBin = path.join(repoRoot, 'packages/millwright/bin/millwright.mjs');
const chromeBin = resolveChromiumExecutable();

const matrix = [
  ['ordered', ['--workers=2'], 0],
  ['parallel', ['--workers=2'], 0],
  ['retry', ['--retries=1'], 0],
  ['exhaust', ['--retries=1'], 1],
  ['serial-group', ['--retries=1'], 0],
  ['fixtures', [], 0],
  ['fixture-failure', [], 1],
  ['teardown-failure', [], 1],
  ['context', [], 0],
  ['timeout', [], 1],
  ['worker-crash', ['--retries=1'], 0],
  ['max-failures', ['--max-failures=1'], 1],
];

const engines = [
  {
    name: 'stock',
    buildCommand: (spec, args, outputDir) => [
      playwrightCli, 'test', '-c', path.join(__dirname, 'playwright.config.mjs'),
      spec, ...args, '--output', outputDir,
    ],
  },
  {
    name: 'millwright-virtual',
    buildCommand: (spec, args, outputDir) => [
      millwrightBin, '--worker-isolation=virtual',
      spec === 'context.spec.js' ? '--browser-roots=1' : '--browser-roots=0',
      'test', '-c', path.join(__dirname, 'playwright.config.mjs'),
      spec, ...args, '--output', outputDir,
    ],
  },
  {
    name: 'millwright-process',
    buildCommand: (spec, args, outputDir) => [
      millwrightBin, '--worker-isolation=process',
      spec === 'context.spec.js' ? '--browser-roots=1' : '--browser-roots=0',
      'test', '-c', path.join(__dirname, 'playwright.config.mjs'),
      spec, ...args, '--output', outputDir,
    ],
  },
];

let failed = false;

for (const engine of engines) {
  console.log(`\n=== Conformance Matrix: ${engine.name} ===`);
  const dir = path.join(__dirname, 'runs', engine.name);
  mkdirSync(dir, { recursive: true });
  const summaries = [];

  for (const [name, args, expected] of matrix) {
    const tracePath = path.join(dir, `${name}.jsonl`);
    writeFileSync(tracePath, '');
    const outputDir = path.join(dir, 'artifacts', name);
    const cmdArgs = engine.buildCommand(`${name}.spec.js`, args, outputDir);
    const proc = spawnSync(process.execPath, cmdArgs, {
      cwd: __dirname,
      env: {
        ...process.env,
        TRACE_PATH: tracePath,
        ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
      },
      encoding: 'utf8',
      timeout: 30000,
    });
    const combinedLog = String(proc.stdout || '') + String(proc.stderr || '') + String(proc.error || '');
    writeFileSync(path.join(dir, `${name}.log`), combinedLog);
    const rawTrace = readFileSync(tracePath, 'utf8').trim();
    const trace = rawTrace ? rawTrace.split('\n').filter(Boolean).map(JSON.parse) : [];
    summaries.push({
      name,
      args,
      expected,
      exit: proc.status,
      signal: proc.signal,
      runEnd: trace.at(-1)?.status,
      traceEvents: trace.length,
    });
    const ok = proc.status === expected;
    if (!ok) {
      console.error(`  [FAIL] ${name}: exit=${proc.status} expected=${expected}`);
      console.error(combinedLog.slice(-1500));
    }
  }

  writeFileSync(path.join(dir, 'reference-summary.json'), JSON.stringify(summaries, null, 2) + '\n');
  const checkProc = spawnSync(process.execPath, [path.join(__dirname, 'check.mjs'), dir], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (checkProc.status !== 0)
    failed = true;
}

// Now run Millwright's ratified defect-fix, Tier-1 security, and virtual-isolation witness specs
console.log('\n=== Millwright Ratified Improvements & Security Witnesses ===');
const bwRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=2',
    '--asset-cache',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'defects.spec.js',
    'security.spec.js',
    'virtual-isolation.spec.js',
    'asset-cache.spec.js',
    'http-cache-isolation.spec.js',
    'realworld-ts-pom.spec.ts',
    '--output', path.join(__dirname, 'runs', 'millwright-improvements'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 60000,
  },
);
if (bwRun.status !== 0)
  failed = true;

// Verify Defect #4: test.skip() in afterEach fails (exit 1) instead of silently marking test skipped
console.log('\n=== Millwright Defect #4 Witness (afterEach test.skip fails) ===');
const defect4Run = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=0',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'defect4-aftereach-skip.spec.js',
    '--reporter=json',
    '--output', path.join(__dirname, 'runs', 'millwright-defect4'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    encoding: 'utf8',
    timeout: 30000,
  },
);
let defect4Ok = false;
try {
  const parsed = JSON.parse(defect4Run.stdout);
  const resultStatus = parsed.suites?.[0]?.specs?.[0]?.tests?.[0]?.results?.[0]?.status;
  defect4Ok = defect4Run.status === 1 && resultStatus === 'failed';
  console.log(`  defect-4 afterEach test.skip(): exit=${defect4Run.status}, status=${resultStatus} -> ${defect4Ok ? 'PASS' : 'FAIL'}`);
} catch (err) {
  console.error('  defect-4 parse error:', err.message, defect4Run.stdout, defect4Run.stderr);
}
if (!defect4Ok)
  failed = true;

// Verify opt-in --fast-headless preserves hover/pointer media queries while skipping image decode
console.log('\n=== Millwright Opt-In --fast-headless Witness ===');
const fastHeadlessRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    '--fast-headless',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'fast-headless.spec.js',
    '--output', path.join(__dirname, 'runs', 'millwright-fast-headless'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (fastHeadlessRun.status !== 0)
  failed = true;

// Verify zero-fork --lazy-paint preserves layout, transformed hit-testing, ARIA, screenshots, and PDFs on stock Chromium
console.log('\n=== Millwright Zero-Fork --lazy-paint Capture Parity Witness ===');
const lazyPaintRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    '--lazy-paint',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'chromium-capture-parity.spec.js',
    '--output', path.join(__dirname, 'runs', 'millwright-lazy-paint'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (lazyPaintRun.status !== 0)
  failed = true;

// Bytecode consumption is measured separately in bench/v8-cache-consumption.mjs.
console.log('\n=== Millwright --v8-code-cache isolation ===');
const v8CodeCacheRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--v8-code-cache',
    '--lazy-paint',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'v8-code-cache.spec.js',
    'http-cache-isolation.spec.js',
    '--workers=1',
    '--output', path.join(__dirname, 'runs', 'millwright-v8-code-cache'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (v8CodeCacheRun.status !== 0)
  failed = true;

// Verify Phase 3A zero-fork --pack-renderers packs 8 concurrent isolated tests into <= 2 Chromium Renderers
console.log('\n=== Millwright Phase 3A --pack-renderers Multi-Test Renderer Packing Witness ===');
const packRenderersRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--no-config',
    '--worker-isolation=virtual',
    '--pack-renderers',
    '--pack-origin-mode=passthrough',
    '--pack-host-invariant-assets',
    '--renderer-limit=2',
    '--asset-cache',
    '--lazy-paint',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'pack-renderers.spec.js',
    '--workers=8',
    '--output', path.join(__dirname, 'runs', 'millwright-pack-renderers'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (packRenderersRun.status !== 0)
  failed = true;
if (spawnSync(process.execPath, [path.join(__dirname, 'packed-https.mjs')], {
  stdio: 'inherit', env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
}).status !== 0) failed = true;

// Verify declarative millwright.config.json, explicit rewrite mode, host-dependent cache isolation,
// and declarative isolateTests native-context fallback
console.log('\n=== Millwright Declarative Config & Origin Contract Witness ===');
const cfgWitnessDir = path.join(__dirname, 'runs', 'millwright-config-contract');
mkdirSync(cfgWitnessDir, { recursive: true });
const cfgWitnessFile = path.join(cfgWitnessDir, 'millwright.config.json');
writeFileSync(cfgWitnessFile, JSON.stringify({
  workerIsolation: 'virtual',
  assetCache: true,
  lazyPaint: true,
  packRenderers: {
    enabled: true,
    rendererLimit: 2,
    originMode: 'rewrite',
    isolateTests: ['native-isolated-passkey'],
  },
}, null, 2) + '\n');
const configContractRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--millwright-config', cfgWitnessFile,
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'config-and-origin-contract.spec.js',
    '--workers=2',
    '--output', cfgWitnessDir,
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (configContractRun.status !== 0)
  failed = true;

// Verify Phase 3B opt-in --timewarp accelerates JS debounces, CSS transitions, and monotonic clocks
console.log('\n=== Millwright Phase 3B --timewarp Clock & Animation Acceleration Witness ===');
const timewarpRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    '--timewarp=10',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'timewarp.spec.js',
    '--workers=1',
    '--output', path.join(__dirname, 'runs', 'millwright-timewarp'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (timewarpRun.status !== 0)
  failed = true;

// Verify pooled browser crash auto-respawn in an isolated 1-root run
console.log('\n=== Millwright Pooled Browser Crash Auto-Respawn Witness ===');
const crashRecoveryRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'browser-crash-recovery.spec.js',
    '--workers=1',
    '--output', path.join(__dirname, 'runs', 'millwright-crash-recovery'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 30000,
  },
);
if (crashRecoveryRun.status !== 0)
  failed = true;

// Verify parallel trace + screenshot-on-failure + error-context isolation across concurrent virtual workers
console.log('\n=== Millwright Parallel Artifacts (Trace / Screenshot / Error-Context) Isolation Witness ===');
const artifactsRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'artifacts-isolation.spec.js',
    '--workers=2',
    '--reporter=json',
    '--output', path.join(__dirname, 'runs', 'millwright-artifacts'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    encoding: 'utf8',
    timeout: 45000,
  },
);
let artifactsOk = false;
try {
  const parsed = JSON.parse(artifactsRun.stdout);
  const specs = parsed.suites?.[0]?.specs || [];
  const passSpec = specs.find(s => s.title.startsWith('artifact-pass'));
  const failSpec = specs.find(s => s.title.startsWith('artifact-fail'));
  const passRes = passSpec?.tests?.[0]?.results?.[0];
  const failRes = failSpec?.tests?.[0]?.results?.[0];
  const passAtt = (passRes?.attachments || []).map(a => a.name);
  const failAtt = (failRes?.attachments || []).map(a => a.name);
  const passScreenshots = passAtt.filter(n => n === 'screenshot').length;
  const failScreenshots = failAtt.filter(n => n === 'screenshot').length;
  artifactsOk =
    artifactsRun.status === 1 &&
    passRes?.status === 'passed' &&
    failRes?.status === 'failed' &&
    passAtt.includes('trace') &&
    passScreenshots === 0 &&
    !passAtt.includes('error-context') &&
    failAtt.includes('trace') &&
    failAtt.includes('error-context') &&
    failScreenshots === 1;
  console.log(
    `  artifacts-isolation: pass=[${passAtt.join(',')}] fail=[${failAtt.join(',')}] -> ${artifactsOk ? 'PASS' : 'FAIL'}`,
  );
  if (!artifactsOk) {
    console.error('  passRes:', JSON.stringify(passRes?.attachments), 'failRes:', JSON.stringify(failRes?.attachments));
  }
} catch (err) {
  console.error('  artifacts-isolation parse error:', err.message, artifactsRun.stdout?.slice(-1000), artifactsRun.stderr?.slice(-1000));
}
if (!artifactsOk)
  failed = true;

// Verify Rust dynamic cross-runner work-stealing (3 concurrent runners, Bearer auth, LPT history, exactly-once)
console.log('\n=== Millwright Rust Dynamic Cross-Runner Work-Stealing Witness ===');
const wsWitness = spawnSync(
  process.execPath,
  [path.join(__dirname, 'work-steal-witness.js')],
  {
    cwd: repoRoot,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 60000,
  },
);
if (wsWitness.status !== 0)
  failed = true;

// Verify Full-Stack Real-World Dogfood Suite (TS config, webServer, globalSetup/Teardown,
// setup->chromium project dependencies, storageState auth, producedEnvByProjectId, RFC-9111 asset cache)
console.log('\n=== Millwright Full-Stack Real-World Dogfood Witness ===');
const dogfoodTmp = path.join(__dirname, 'runs', 'dogfood-tmp');
rmSync(dogfoodTmp, { recursive: true, force: true });
mkdirSync(dogfoodTmp, { recursive: true });
const dogfoodRun = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=2',
    '--adaptive',
    '--asset-cache',
    'test',
    '-c', path.join(__dirname, 'dogfood', 'playwright.config.ts'),
    '--output', path.join(__dirname, 'runs', 'millwright-dogfood'),
  ],
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      DOGFOOD_TMP_DIR: dogfoodTmp,
      DOGFOOD_PORT: String(41800 + Math.floor(Math.random() * 1000)),
      ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
    },
    stdio: 'inherit',
    timeout: 60000,
  },
);
const dogfoodMarkersOk =
  existsSync(path.join(dogfoodTmp, 'global-setup.marker')) &&
  existsSync(path.join(dogfoodTmp, 'global-teardown.marker')) &&
  existsSync(path.join(dogfoodTmp, 'auth.json'));
if (dogfoodRun.status !== 0 || !dogfoodMarkersOk) {
  console.error(`  dogfood witness FAILED (exit=${dogfoodRun.status}, markersOk=${dogfoodMarkersOk})`);
  failed = true;
} else {
  console.log('  dogfood full-stack witness (TS config + webServer + globalSetup/Teardown + setup->chromium storageState + producedEnv + asset-cache): PASS');
}

// Verify Phase 3C Option B M x K Hybrid Multi-Isolate Node Sharding (--node-hosts=2):
// single-coordinator ownership, unique h{id}g{gen} synthetic-origin isolation + cross-host asset-cache,
// and SIGKILL host crash containment with /dev/shm V8 cache sweep and zero orphan processes.
console.log('\n=== Millwright Phase 3C Option B Hybrid Multi-Isolate Sharding Witness (--node-hosts=2) ===');
const shardedWitness = spawnSync(
  process.execPath,
  [path.join(__dirname, 'sharded-hosts-witness.js')],
  {
    cwd: repoRoot,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 90000,
  },
);
if (shardedWitness.status !== 0)
  failed = true;

// Verify Phase 4 Named Profiles (--profile=<name>, strict precedence) and Workload Profiler (`millwright profile`)
console.log('\n=== Millwright Phase 4 Named Profiles & Workload Profiler Witness ===');
const phase4Run = spawnSync(
  process.execPath,
  [
    millwrightBin,
    '--no-config',
    '--worker-isolation=virtual',
    '--browser-roots=0',
    'test',
    '-c', path.join(__dirname, 'playwright-millwright.config.mjs'),
    'profiles-and-profiler.spec.js',
    '--workers=1',
    '--output', path.join(__dirname, 'runs', 'millwright-phase4-profiles'),
  ],
  {
    cwd: __dirname,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 90000,
  },
);
if (phase4Run.status !== 0)
  failed = true;

if (failed) {
  console.error('\nCONFORMANCE FAILED');
  process.exitCode = 1;
} else {
  console.log('\nALL CONFORMANCE WITNESSES PASSED (3x15/15 matrix + Millwright defect/security/isolation witnesses)');
}
