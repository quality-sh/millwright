import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const millwrightBin = path.join(repoRoot, 'packages/millwright/bin/millwright.mjs');

function runChild(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timer = null;
    if (options.timeout) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, options.timeout);
    }
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (status, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

// @provenance verification: examples
// @provenance rule: rule_mw_profile_preset_precedence
test('named-profiles: 4 presets, strict precedence (defaults < profile < config < env < CLI), nested packRenderers merge, fail-fast on unknown', async () => {
  const { VALID_PROFILES, resolveProfileDefaults } = await import('../../packages/millwright/src/profiles.js');
  const { resolveMillwrightOptions } = await import('../../packages/millwright/src/configLoader.js');

  expect(VALID_PROFILES).toEqual(['compat', 'balanced', 'spa-heavy', 'io-dense']);

  // 1. Verify all 4 preset definitions via CLI --profile
  const compat = await resolveMillwrightOptions(['--no-config', '--profile=compat', 'test'], {}, repoRoot);
  expect(compat.profile).toBe('compat');
  expect(compat.workerIsolation).toBe('process');
  expect(compat.assetCache).toBe(false);
  expect(compat.lazyPaint).toBe(false);
  expect(compat.v8CodeCache).toBe(false);
  expect(compat.fastHeadless).toBe(false);
  expect(compat.warmContexts).toBe(false);
  expect(compat.packRenderers).toBe(false);
  expect(compat.nodeHosts).toBe('1');
  expect(compat.adaptive).toBe(false);

  const balanced = await resolveMillwrightOptions(['--no-config', '--profile', 'balanced', 'test'], {}, repoRoot);
  expect(balanced.profile).toBe('balanced');
  expect(balanced.workerIsolation).toBe('virtual');
  expect(balanced.assetCache).toBe(true);
  expect(balanced.lazyPaint).toBe(true);
  expect(balanced.v8CodeCache).toBe(false);
  expect(balanced.warmContexts).toBe(true);
  expect(balanced.packRenderers).toBe(false);
  expect(balanced.nodeHosts).toBe('1');

  const spaHeavy = await resolveMillwrightOptions(['--no-config', '--profile=spa-heavy', 'test'], {}, repoRoot);
  expect(spaHeavy.profile).toBe('spa-heavy');
  expect(spaHeavy.workerIsolation).toBe('virtual');
  expect(spaHeavy.assetCache).toBe(true);
  expect(spaHeavy.lazyPaint).toBe(true);
  expect(spaHeavy.v8CodeCache).toBe(true);
  expect(spaHeavy.warmContexts).toBe(true);
  expect(spaHeavy.packRenderers).toBe(false);
  expect(spaHeavy.nodeHosts).toBe('1');

  const ioDense = await resolveMillwrightOptions(['--no-config', '--profile=io-dense', 'test'], {}, repoRoot);
  expect(ioDense.profile).toBe('io-dense');
  expect(ioDense.workerIsolation).toBe('virtual');
  expect(ioDense.assetCache).toBe(true);
  expect(ioDense.lazyPaint).toBe(true);
  expect(ioDense.v8CodeCache).toBe(false);
  expect(ioDense.warmContexts).toBe(true);
  expect(ioDense.packRenderers).toBe(true);
  expect(ioDense.packOriginMode).toBe('passthrough');
  expect(ioDense.packHostInvariantAssets).toBe(false);
  expect(ioDense.adaptive).toBe(true);
  expect(ioDense.nodeHosts).toBe('1');

  // 2. Verify strict precedence: defaults < profile < config file < env < CLI + nested packRenderers merge
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-prof-prec-'));
  try {
    const cfgPath = path.join(tmpDir, 'millwright.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      profile: 'io-dense',
      v8CodeCache: true, // overrides io-dense's v8CodeCache: false
      packRenderers: {
        rendererLimit: 4,
        originMode: 'rewrite', // overrides io-dense's passthrough
        isolateTests: ['passkeys.spec.mjs'],
      },
    }));

    // Config file overrides profile defaults while inheriting unspecified profile fields (hostInvariantAssets, adaptive, assetCache, lazyPaint)
    const fromFile = await resolveMillwrightOptions(['test'], {}, tmpDir);
    expect(fromFile.profile).toBe('io-dense');
    expect(fromFile.v8CodeCache).toBe(true);
    expect(fromFile.assetCache).toBe(true);
    expect(fromFile.lazyPaint).toBe(true);
    expect(fromFile.adaptive).toBe(true);
    expect(fromFile.packRenderers).toBe(true);
    expect(fromFile.rendererLimit).toBe('4');
    expect(fromFile.packOriginMode).toBe('rewrite');
    expect(fromFile.packHostInvariantAssets).toBe(false);
    expect(fromFile.packConfig.isolateTests).toEqual(['passkeys.spec.mjs']);

    // Env overrides config file & profile (both profile selection and individual params)
    const fromEnv = await resolveMillwrightOptions(
      ['test'],
      {
        MILLWRIGHT_PROFILE: 'balanced',
        MILLWRIGHT_PACK_ORIGIN_MODE: 'passthrough',
        MILLWRIGHT_V8_CODE_CACHE: '0',
      },
      tmpDir,
    );
    expect(fromEnv.profile).toBe('balanced');
    expect(fromEnv.packOriginMode).toBe('passthrough');
    expect(fromEnv.v8CodeCache).toBe(false);
    // File explicitly set packRenderers.rendererLimit=4 + isolateTests, which still overrides balanced profile
    expect(fromEnv.packRenderers).toBe(true);
    expect(fromEnv.rendererLimit).toBe('4');
    expect(fromEnv.packConfig.isolateTests).toEqual(['passkeys.spec.mjs']);

    // Explicit CLI overrides env, config file, and profile
    const fromCli = await resolveMillwrightOptions(
      ['--profile=compat', '--no-pack-renderers', '--asset-cache', '--worker-isolation=virtual', 'test'],
      {
        MILLWRIGHT_PROFILE: 'io-dense',
        MILLWRIGHT_ASSET_CACHE: '0',
        MILLWRIGHT_PACK_RENDERERS: '1',
      },
      tmpDir,
    );
    expect(fromCli.profile).toBe('compat');
    expect(fromCli.packRenderers).toBe(false);
    expect(fromCli.assetCache).toBe(true);
    expect(fromCli.workerIsolation).toBe('virtual');
    expect(fromCli.lazyPaint).toBe(false); // from compat profile

    // 3. Fail-fast on unknown profile name (direct API, CLI, env, and config file)
    expect(() => resolveProfileDefaults('turbo-max')).toThrow(/Unknown profile "turbo-max".*compat, balanced, spa-heavy, io-dense/);
    await expect(resolveMillwrightOptions(['--no-config', '--profile=bogus', 'test'], {}, tmpDir))
      .rejects.toThrow(/Unknown profile "bogus"/);
    await expect(resolveMillwrightOptions(['--no-config', 'test'], { MILLWRIGHT_PROFILE: 'nope' }, tmpDir))
      .rejects.toThrow(/Unknown profile "nope"/);

    const badCfg = path.join(tmpDir, 'bad-profile.json');
    fs.writeFileSync(badCfg, JSON.stringify({ profile: 'unknown-preset' }));
    await expect(resolveMillwrightOptions(['--millwright-config', badCfg, 'test'], {}, tmpDir))
      .rejects.toThrow(/Unknown profile "unknown-preset"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_workload_profiler_audit
test('workload-profiler: end-to-end compatibility audit, skew & work-stealing detection, isolateTests, config write & execution, and process.chdir -> compat', async () => {
  test.setTimeout(60000);

  // Spin up a self-contained HTTP fixture server with fast, slow (skew > 3x), and cacheable bundle endpoints
  const bundleJs = 'window.__PROF_BUNDLE = "ok-v1";\n';
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/bundle.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=3600, immutable',
      });
      res.end(bundleJs);
      return;
    }
    if (u.pathname === '/api/fast') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, mode: 'fast' }));
      }, 180);
      return;
    }
    if (u.pathname === '/api/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, mode: 'slow' }));
      }, 1700);
      return;
    }
    if (u.pathname === '/passkey') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><html><body><div id="pk">passkey-page</div></body></html>');
      return;
    }
    const endpoint = u.pathname === '/slow' ? '/api/slow' : '/api/fast';
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><body>
      <div id="status">loading</div>
      <script src="/bundle.js"></script>
      <script>
        fetch(${JSON.stringify(endpoint)})
          .then(r => r.json())
          .then(d => { document.getElementById('status').textContent = d.mode + ':' + window.__PROF_BUNDLE; });
      </script>
    </body></html>`);
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const runsDir = path.join(repoRoot, 'conformance', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(runsDir, 'mw-profiler-e2e-'));
  const cleanChildEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('MILLWRIGHT_') && k !== 'TEST_WORKER_INDEX' && k !== 'TEST_PARALLEL_INDEX',
    ),
  );
  try {
    const fixtureDir = path.join(tmpRoot, 'http-suite');
    const specsDir = path.join(fixtureDir, 'specs');
    fs.mkdirSync(specsDir, { recursive: true });

    const fixtureConfig = path.join(fixtureDir, 'playwright.config.mjs');
    const chromeBin = process.env.CHROME_BIN || '';
    fs.writeFileSync(fixtureConfig, `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'specs',
  fullyParallel: true,
  timeout: 15000,
  retries: 0,
  reporter: 'line',
  use: {
    baseURL: ${JSON.stringify(baseUrl)},
    launchOptions: { ${chromeBin ? `executablePath: ${JSON.stringify(chromeBin)}` : ''} },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
`);

    // (a) 4 normal HTTP tests (3 fast + 1 deliberately slow for duration skew > 3x)
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(specsDir, `fast-${i}.spec.mjs`), `import { test, expect } from '@playwright/test';
test('fast http test #${i}', async ({ page }) => {
  await page.goto('/fast');
  await expect(page.locator('#status')).toHaveText('fast:ok-v1');
});
`);
    }

    fs.writeFileSync(path.join(specsDir, 'slow-tail.spec.mjs'), `import { test, expect } from '@playwright/test';
test('slow skewed http test', async ({ page }) => {
  await page.goto('/slow');
  await expect(page.locator('#status')).toHaveText('slow:ok-v1');
});
`);

    // (b) 1 passkeys.spec.mjs referencing navigator.credentials and storageState
    fs.writeFileSync(path.join(specsDir, 'passkeys.spec.mjs'), `import { test, expect } from '@playwright/test';
test('passkey credential & storageState flow', async ({ context, page }) => {
  await page.goto('/passkey');
  await expect(page.locator('#pk')).toHaveText('passkey-page');
  const credType = await page.evaluate(() => typeof navigator.credentials);
  expect(credType).toBe('object');
  const state = await context.storageState();
  expect(Array.isArray(state.cookies)).toBe(true);
});
`);

    const outConfigPath = path.join(tmpRoot, 'generated-millwright.config.json');

    // Run `millwright profile --json --write-config <outPath> --sample-workers=2 -c <fixtureConfig>`
    const profRun = await runChild(
      [
        millwrightBin,
        'profile',
        '--json',
        '--write-config', outConfigPath,
        '--sample-workers=2',
        '-c', fixtureConfig,
      ],
      {
        cwd: repoRoot,
        env: cleanChildEnv,
        timeout: 45000,
      },
    );

    expect(profRun.status, `profile stderr: ${profRun.stderr}`).toBe(0);
    const report = JSON.parse(profRun.stdout);

    // Verify JSON report structure
    expect(report.schemaVersion).toBe(1);
    expect(report.mode).toBe('full');
    expect(report.compatibility.specFilesCount).toBe(5);
    expect(report.compatibility.hasProcessChdir).toBe(false);
    expect(report.compatibility.packableFilePct).toBe(80);
    expect(report.compatibility.isolateTests).toContain('passkeys.spec.mjs');

    // Verify runtime sample telemetry & duration skew + work-stealing flag
    expect(report.sample.testsTotal).toBe(5);
    expect(report.sample.testsPassed).toBe(5);
    expect(report.sample.testsFailed).toBe(0);
    expect(report.sample.peakPssMiB).toBeGreaterThan(0);
    expect(report.sample.estimatedMiBPerWorker).toBeGreaterThanOrEqual(15);
    expect(report.sample.durationSkew).toBeGreaterThanOrEqual(3.0);
    expect(report.recommendations.fleetSizing.workStealingRecommended).toBe(true);
    expect(report.recommendations.fleetSizing.guidance).toContain('millwright coord');

    // Verify runner sizing & nodeHosts guidance
    expect(report.recommendations.runnerSizing.runner2vcpu8gib.nodeHosts).toBe(1);
    expect(report.recommendations.runnerSizing.runner2vcpu8gib.safeWorkers).toBeGreaterThanOrEqual(2);
    expect(report.recommendations.runnerSizing.runner4vcpu16gib.safeWorkers).toBeGreaterThanOrEqual(2);

    // Verify generated config file exists, is valid JSON, and executes the fixture suite 100% cleanly!
    expect(fs.existsSync(outConfigPath)).toBe(true);
    const writtenCfg = JSON.parse(fs.readFileSync(outConfigPath, 'utf8'));
    expect(writtenCfg).toEqual(report.recommendedConfig);
    expect(['balanced', 'io-dense', 'spa-heavy']).toContain(writtenCfg.profile);
    if (writtenCfg.packRenderers) {
      expect(writtenCfg.packRenderers.isolateTests).toContain('passkeys.spec.mjs');
    }

    const runWithGenCfg = await runChild(
      [
        millwrightBin,
        '--millwright-config', outConfigPath,
        'test',
        '-c', fixtureConfig,
        '--workers=2',
      ],
      {
        cwd: repoRoot,
        env: cleanChildEnv,
        timeout: 30000,
      },
    );
    expect(runWithGenCfg.status, `generated config test run failed:\n${runWithGenCfg.stdout}\n${runWithGenCfg.stderr}`).toBe(0);

    // (c) Separate temp dir with process.chdir() -> verifies `compat` recommendation
    const chdirDir = path.join(tmpRoot, 'chdir-suite');
    fs.mkdirSync(path.join(chdirDir, 'specs'), { recursive: true });
    const chdirConfig = path.join(chdirDir, 'playwright.config.mjs');
    fs.writeFileSync(chdirConfig, `import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: 'specs' });
`);
    fs.writeFileSync(path.join(chdirDir, 'specs', 'cwd.spec.mjs'), `import { test } from '@playwright/test';
test('mutates cwd', async () => {
  process.chdir(process.cwd());
});
`);

    const chdirProf = await runChild(
      [
        millwrightBin,
        'profile',
        '--json',
        '--static-only',
        '-c', chdirConfig,
      ],
      {
        cwd: repoRoot,
        env: cleanChildEnv,
        timeout: 15000,
      },
    );
    expect(chdirProf.status, `chdir profile stderr: ${chdirProf.stderr}`).toBe(0);
    const chdirReport = JSON.parse(chdirProf.stdout);
    expect(chdirReport.compatibility.hasProcessChdir).toBe(true);
    expect(chdirReport.recommendations.recommendedProfile).toBe('compat');
    expect(chdirReport.recommendedConfig.profile).toBe('compat');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
