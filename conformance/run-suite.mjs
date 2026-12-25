import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveChromiumExecutable } from '../packages/bloodwright/src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const bloodwrightBin = path.join(repoRoot, 'packages/bloodwright/bin/bloodwright.mjs');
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
    name: 'bloodwright-virtual',
    buildCommand: (spec, args, outputDir) => [
      bloodwrightBin, '--worker-isolation=virtual',
      spec === 'context.spec.mjs' ? '--browser-roots=1' : '--browser-roots=0',
      'test', '-c', path.join(__dirname, 'playwright.config.mjs'),
      spec, ...args, '--output', outputDir,
    ],
  },
  {
    name: 'bloodwright-process',
    buildCommand: (spec, args, outputDir) => [
      bloodwrightBin, '--worker-isolation=process',
      spec === 'context.spec.mjs' ? '--browser-roots=1' : '--browser-roots=0',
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
    const cmdArgs = engine.buildCommand(`${name}.spec.mjs`, args, outputDir);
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

// Now run Bloodwright's ratified defect-fix, Tier-1 security, and virtual-isolation witness specs
console.log('\n=== Bloodwright Ratified Improvements & Security Witnesses ===');
const bwRun = spawnSync(
  process.execPath,
  [
    bloodwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=2',
    '--asset-cache',
    'test',
    '-c', path.join(__dirname, 'bloodwright.config.mjs'),
    'defects.spec.mjs',
    'security.spec.mjs',
    'virtual-isolation.spec.mjs',
    'asset-cache.spec.mjs',
    'realworld-ts-pom.spec.ts',
    '--output', path.join(__dirname, 'runs', 'bloodwright-improvements'),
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
console.log('\n=== Bloodwright Defect #4 Witness (afterEach test.skip fails) ===');
const defect4Run = spawnSync(
  process.execPath,
  [
    bloodwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=0',
    'test',
    '-c', path.join(__dirname, 'bloodwright.config.mjs'),
    'defect4-aftereach-skip.spec.mjs',
    '--reporter=json',
    '--output', path.join(__dirname, 'runs', 'bloodwright-defect4'),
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
console.log('\n=== Bloodwright Opt-In --fast-headless Witness ===');
const fastHeadlessRun = spawnSync(
  process.execPath,
  [
    bloodwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    '--fast-headless',
    'test',
    '-c', path.join(__dirname, 'bloodwright.config.mjs'),
    'fast-headless.spec.mjs',
    '--output', path.join(__dirname, 'runs', 'bloodwright-fast-headless'),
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

// Verify pooled browser crash auto-respawn in an isolated 1-root run
console.log('\n=== Bloodwright Pooled Browser Crash Auto-Respawn Witness ===');
const crashRecoveryRun = spawnSync(
  process.execPath,
  [
    bloodwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    'test',
    '-c', path.join(__dirname, 'bloodwright.config.mjs'),
    'browser-crash-recovery.spec.mjs',
    '--workers=1',
    '--output', path.join(__dirname, 'runs', 'bloodwright-crash-recovery'),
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
console.log('\n=== Bloodwright Parallel Artifacts (Trace / Screenshot / Error-Context) Isolation Witness ===');
const artifactsRun = spawnSync(
  process.execPath,
  [
    bloodwrightBin,
    '--worker-isolation=virtual',
    '--browser-roots=1',
    'test',
    '-c', path.join(__dirname, 'bloodwright.config.mjs'),
    'artifacts-isolation.spec.mjs',
    '--workers=2',
    '--reporter=json',
    '--output', path.join(__dirname, 'runs', 'bloodwright-artifacts'),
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
console.log('\n=== Bloodwright Rust Dynamic Cross-Runner Work-Stealing Witness ===');
const wsWitness = spawnSync(
  process.execPath,
  [path.join(__dirname, 'work-steal-witness.mjs')],
  {
    cwd: repoRoot,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: 'inherit',
    timeout: 60000,
  },
);
if (wsWitness.status !== 0)
  failed = true;

if (failed) {
  console.error('\nCONFORMANCE FAILED');
  process.exitCode = 1;
} else {
  console.log('\nALL CONFORMANCE WITNESSES PASSED (3x15/15 matrix + Bloodwright defect/security/isolation witnesses)');
}
