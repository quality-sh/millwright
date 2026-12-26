#!/usr/bin/env node
// I/O-Bound Concurrency-Ceiling Sweep:
// Measures true CI concurrency density under realistic staging API latency (3 x 500ms = 1.5s I/O wait
// + 1.0 MiB SPA JS bundle + 300 DOM cards + click interactions per test) on 2 vCPUs (taskset -c 0,1).
//
// Sweeps workers W = 4, 8, 16, 24, 32, 48, 64 and records:
// - Throughput (tests/min)
// - Peak whole-tree PSS (MiB) & MiB per concurrent worker
// - Peak OS process count
// - Per-test p50 & p95 duration (ms) — reveals the exact CPU/IPC contention knee
// - Per-role PSS breakdown at peak (node, chromium-browser, chromium-renderer, chromium-gpu, chromium-utility)
// - Safe memory watchdog (aborts cleanly above 5,200 MiB PSS so the host never swaps/OOMs)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const millwrightBin = path.join(repoRoot, 'packages/millwright/bin/millwright.mjs');
const stockPlaywrightBin = path.join(repoRoot, 'node_modules/.bin/playwright');

const RAM_WATCHDOG_MIB = Number(process.env.MW_RAM_GUARD_MIB || 5200);
const CPU_SET = process.env.MW_CPU_SET || '0,1';

function sampleProcessTree(rootPid) {
  try {
    const pids = fs.readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(Number);
    const children = new Map();
    for (const p of pids) {
      try {
        const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
        const rp = st.lastIndexOf(')');
        const ppid = Number(st.slice(rp + 2).split(' ')[1]);
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid).push(p);
      } catch {}
    }
    const q = [rootPid];
    const seen = new Set(q);
    let totalPssKb = 0;
    const roles = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };
    const counts = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };

    while (q.length) {
      const cur = q.shift();
      for (const c of children.get(cur) || []) {
        if (!seen.has(c)) { seen.add(c); q.push(c); }
      }
      let pssKb = 0;
      try {
        const rollup = fs.readFileSync(`/proc/${cur}/smaps_rollup`, 'utf8');
        const m = rollup.match(/^Pss:\s+(\d+)/m);
        if (m) pssKb = Number(m[1]);
      } catch {}
      totalPssKb += pssKb;

      let role = 'other';
      try {
        const cmd = fs.readFileSync(`/proc/${cur}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes('type=renderer')) role = 'renderer';
        else if (cmd.includes('type=gpu-process')) role = 'gpu';
        else if (cmd.includes('type=utility') || cmd.includes('type=zygote')) role = 'utility';
        else if (cmd.includes('headless') || cmd.includes('chrome')) role = 'browser';
        else if (cmd.includes('node')) role = 'node';
      } catch {}
      roles[role] += pssKb;
      counts[role] += 1;
    }

    const roleMiB = {};
    for (const k of Object.keys(roles)) roleMiB[k] = Math.round(roles[k] / 1024);
    return {
      totalPssMiB: Math.round(totalPssKb / 1024),
      procCount: seen.size,
      roleMiB,
      counts,
    };
  } catch {
    return { totalPssMiB: 0, procCount: 0, roleMiB: {}, counts: {} };
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function parseDurationsFromJsonReport(raw, expectedTestCount) {
  const durations = [];
  const outcomesByTest = new Map();
  let passed = 0;
  let failed = 0;
  let duplicateOutcomes = 0;
  let reportComplete = false;
  let topLevelErrors = 0;
  let statsMatch = false;

  const startIdx = raw.indexOf('{');
  if (startIdx < 0) {
    return { durations, passed, failed, uniqueTotal: 0, duplicateOutcomes, reportComplete, topLevelErrors, statsMatch };
  }
  try {
    const json = JSON.parse(raw.slice(startIdx));
    if (!json || !Array.isArray(json.suites) || typeof json.stats !== 'object' || json.stats === null) {
      return { durations, passed, failed, uniqueTotal: 0, duplicateOutcomes, reportComplete, topLevelErrors, statsMatch };
    }
    reportComplete = true;
    topLevelErrors = Array.isArray(json.errors) ? json.errors.length : 0;

    function walk(suite) {
      for (const spec of suite.specs || []) {
        for (const t of spec.tests || []) {
          const testKey = `${spec.file || ''}:${spec.line || 0}:${spec.title || ''}`;
          const results = Array.isArray(t.results) ? t.results : [];
          if (results.length !== 1) {
            // Multiple results (e.g. retries) or missing result must never silently count as clean pass
            if (results.length > 1) duplicateOutcomes += results.length - 1;
          }
          const finalResult = results[results.length - 1];
          const status = finalResult?.status || 'missing';
          if (typeof finalResult?.duration === 'number') durations.push(finalResult.duration);
          if (outcomesByTest.has(testKey)) {
            duplicateOutcomes++;
          } else {
            outcomesByTest.set(testKey, status);
            if (status === 'passed') passed++;
            else failed++;
          }
        }
      }
      for (const child of suite.suites || []) walk(child);
    }
    for (const s of json.suites) walk(s);

    const st = json.stats;
    statsMatch =
      st.expected === expectedTestCount &&
      (st.unexpected || 0) === 0 &&
      (st.flaky || 0) === 0 &&
      (st.skipped || 0) === 0;
  } catch {
    reportComplete = false;
  }
  durations.sort((a, b) => a - b);
  return {
    durations,
    passed,
    failed,
    uniqueTotal: outcomesByTest.size,
    duplicateOutcomes,
    reportComplete,
    topLevelErrors,
    statsMatch,
  };
}

async function runArm({ label, cmd, args, cwd, env, testCount, workers }) {
  const t0 = performance.now();
  let peakSample = { totalPssMiB: 0, procCount: 0, roleMiB: {}, counts: {} };
  let peakProcs = 0;
  let abortedReason = null;

  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });

  const killTree = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  };

  const timer = setInterval(() => {
    const s = sampleProcessTree(child.pid);
    if (s.totalPssMiB > peakSample.totalPssMiB) peakSample = s;
    if (s.procCount > peakProcs) peakProcs = s.procCount;
    if (s.totalPssMiB > RAM_WATCHDOG_MIB) {
      abortedReason = `RAM_GUARD(>${RAM_WATCHDOG_MIB}MiB, hit ${s.totalPssMiB}MiB)`;
      killTree();
    }
  }, 150);

  const armTimeoutMs = Number(process.env.MW_ARM_TIMEOUT_MS || 180000);
  const timeoutHandle = setTimeout(() => {
    abortedReason = `TIMEOUT(${Math.round(armTimeoutMs / 1000)}s)`;
    killTree();
  }, armTimeoutMs);

  const { code, signal } = await new Promise(resolve => child.on('exit', (c, sig) => resolve({ code: c, signal: sig })));
  clearInterval(timer);
  clearTimeout(timeoutHandle);

  const wallSec = +((performance.now() - t0) / 1000).toFixed(2);
  const report = parseDurationsFromJsonReport(stdout, testCount);
  const { durations, passed, failed, uniqueTotal, duplicateOutcomes, reportComplete, topLevelErrors, statsMatch } = report;
  const ok =
    !abortedReason &&
    code === 0 &&
    signal === null &&
    reportComplete &&
    topLevelErrors === 0 &&
    statsMatch &&
    duplicateOutcomes === 0 &&
    uniqueTotal === testCount &&
    passed === testCount &&
    failed === 0;
  const testsPerMin = ok && wallSec > 0 ? +((passed / wallSec) * 60).toFixed(1) : 0;
  const p50 = percentile(durations, 0.5);
  const p95 = percentile(durations, 0.95);
  const mibPerWorker = workers > 0 ? +(peakSample.totalPssMiB / workers).toFixed(1) : 0;

  if (!ok && !abortedReason) {
    console.error(
      `  [ERR] ${label} exit=${code} sig=${signal} reportComplete=${reportComplete} topErrors=${topLevelErrors} statsMatch=${statsMatch} unique=${uniqueTotal}/${testCount} dupes=${duplicateOutcomes} passed=${passed} failed=${failed}\n${stderr.slice(-800)}`,
    );
  }

  return {
    label,
    workers,
    testCount,
    code,
    signal,
    ok,
    passed,
    failed,
    uniqueTotal,
    duplicateOutcomes,
    reportComplete,
    topLevelErrors,
    statsMatch,
    abortedReason,
    wallSec,
    testsPerMin,
    peakPssMiB: peakSample.totalPssMiB,
    mibPerWorker,
    peakProcs,
    p50,
    p95,
    roleMiB: peakSample.roleMiB,
    counts: peakSample.counts,
  };
}

async function main() {
  const chromeBin = resolveChromiumExecutable();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-conc-sweep-'));

  // Build ~1.0 MiB realistic immutable SPA JS bundle (12,000 real functions + interactive DOM)
  const parts = ['window.__spaReady = false;\n'];
  for (let i = 0; i < 12000; i++) {
    parts.push(`function fn${i}(x){let a=x+${i};for(let k=0;k<2;k++){a=(a*17+k)%997;}return a;}\n`);
  }
  parts.push(`
window.__initJourney = async function(id) {
  const r1 = await (await fetch('/api/session?id=' + id)).json();
  const root = document.getElementById('cards');
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 300; i++) {
    const el = document.createElement('div');
    el.className = 'card';
    el.textContent = r1.tenant + ' item #' + i;
    frag.appendChild(el);
  }
  root.appendChild(frag);
  document.getElementById('stage').textContent = 'loaded:' + r1.tenant;
  document.getElementById('next').addEventListener('click', async () => {
    const r2 = await (await fetch('/api/search?q=' + id)).json();
    document.getElementById('stage').textContent = 'searched:' + r2.hits;
  });
  document.getElementById('save').addEventListener('click', async () => {
    const r3 = await (await fetch('/api/save?id=' + id, { method: 'POST' })).json();
    document.getElementById('stage').textContent = 'saved:' + r3.ok;
  });
  window.__spaReady = true;
};
`);
  const jsBundle = parts.join('');
  const jsMiB = +(Buffer.byteLength(jsBundle) / (1024 * 1024)).toFixed(2);
  const fixedDate = 'Sat, 26 Dec 2026 00:00:00 GMT';
  const apiDelayMs = 500; // 3 x 500ms = 1,500ms pure API I/O wait per test

  let assetFetches = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/app.js') {
      assetFetches++;
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Date': fixedDate,
        'Last-Modified': fixedDate,
      });
      res.end(jsBundle);
      return;
    }
    if (u.pathname.startsWith('/api/')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        if (u.pathname === '/api/session') res.end(JSON.stringify({ tenant: u.searchParams.get('id') || 't' }));
        else if (u.pathname === '/api/search') res.end(JSON.stringify({ hits: 300 }));
        else res.end(JSON.stringify({ ok: true }));
      }, apiDelayMs);
      return;
    }
    const id = u.searchParams.get('id') || '0';
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><head><style>.card{display:inline-block;width:110px;padding:3px;margin:2px;border:1px solid #ccc;}</style></head><body><div id="stage">boot</div><button id="next">Search</button><button id="save">Save</button><div id="cards"></div><script src="/app.js"></script><script>window.__initJourney(${JSON.stringify(id)});</script></body></html>`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const pwPkg = path.join(repoRoot, 'node_modules/@playwright/test/index.mjs');

  function writeSuite(dir, testCount) {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.spec.mjs')) fs.unlinkSync(path.join(dir, f));
    }
    const files = Math.min(testCount, 32);
    for (let f = 0; f < files; f++) {
      let spec = `import { test, expect } from ${JSON.stringify(pwPkg)};\n`;
      for (let i = f; i < testCount; i += files) {
        spec += `
test('journey-${i}', async ({ page }) => {
  await page.goto(${JSON.stringify(`${baseUrl}/?id=j${i}`)}, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#stage')).toHaveText('loaded:j${i}', { timeout: 30000 });
  await expect(page.locator('.card')).toHaveCount(300, { timeout: 30000 });
  await page.click('#next');
  await expect(page.locator('#stage')).toHaveText('searched:300', { timeout: 30000 });
  await page.click('#save');
  await expect(page.locator('#stage')).toHaveText('saved:true', { timeout: 30000 });
});
`;
      }
      fs.writeFileSync(path.join(dir, `suite-${f}.spec.mjs`), spec);
    }
    fs.writeFileSync(
      path.join(dir, 'playwright.config.mjs'),
      `export default { testDir: '.', fullyParallel: true, timeout: 60000, reporter: 'json', use: { launchOptions: ${JSON.stringify(chromeBin ? { executablePath: chromeBin } : {})} } };\n`,
    );
  }

  const baseEnv = { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) };
  console.log(`=== I/O-Bound Concurrency-Ceiling Sweep ===`);
  console.log(`CPU cap: taskset -c ${CPU_SET} | RAM watchdog: ${RAM_WATCHDOG_MIB} MiB | Bundle: ${jsMiB} MiB JS + 300 cards + 1,500ms API wait/test\n`);
  console.log('Arm                      | Workers | Tests |  Throughput | Peak PSS | MiB/W | Procs |   p50ms |   p95ms | Assets | Status');
  console.log('-------------------------|--------:|------:|------------:|---------:|------:|------:|--------:|--------:|-------:|-------');

  function printRow(r, assets) {
    let status;
    if (r.abortedReason) {
      status = r.abortedReason;
    } else if (r.ok) {
      status = `PASS (${r.passed}/${r.testCount})`;
    } else {
      const reasons = [];
      if (r.code !== 0 || r.signal !== null) reasons.push(`exit=${r.code}${r.signal ? '/' + r.signal : ''}`);
      if (!r.reportComplete) reasons.push('incomplete-report');
      if (r.topLevelErrors > 0) reasons.push(`errors=${r.topLevelErrors}`);
      if (r.duplicateOutcomes > 0) reasons.push(`dupes=${r.duplicateOutcomes}`);
      if (!r.statsMatch) reasons.push('stats-mismatch');
      status = `FAIL (${r.passed}/${r.testCount}${reasons.length ? ', ' + reasons.join(' ') : ''})`;
    }
    console.log(
      `${r.label.padEnd(24)} | ${String(r.workers).padStart(7)} | ${String(r.testCount).padStart(5)} | ${String(r.testsPerMin + '/m').padStart(11)} | ${String(r.peakPssMiB + 'M').padStart(8)} | ${String(r.mibPerWorker).padStart(5)} | ${String(r.peakProcs).padStart(5)} | ${String(r.p50).padStart(7)} | ${String(r.p95).padStart(7)} | ${String(assets).padStart(6)} | ${status}`,
    );
  }

  const allResults = [];

  const onlyAdaptive = process.env.MW_ONLY_ADAPTIVE === '1';
  const onlyPacked = process.env.MW_ONLY_PACKED === '1';

  // 1. Stock Playwright sweep
  if (!onlyAdaptive && !onlyPacked) {
    for (const w of [4, 8, 16, 24]) {
      const testCount = Math.max(48, w * 2);
      writeSuite(tmpDir, testCount);
      assetFetches = 0;
      const r = await runArm({
        label: `stock-${w}w`,
        cmd: 'taskset',
        args: ['-c', CPU_SET, stockPlaywrightBin, 'test', '-c', 'playwright.config.mjs', `--workers=${w}`],
        cwd: tmpDir,
        env: baseEnv,
        testCount,
        workers: w,
      });
      allResults.push(r);
      printRow(r, assetFetches);
      if (r.abortedReason || r.peakPssMiB > RAM_WATCHDOG_MIB * 0.88) {
        console.log(`  -> Stopping stock sweep above ${w}w (approaching RAM/stability limit: ${r.peakPssMiB} MiB)`);
        break;
      }
    }

    // 2. Millwright virtual + asset-cache + lazy-paint sweep up to 64 concurrent workers
    for (const [w, roots] of [[4, 1], [8, 1], [16, 2], [24, 2], [32, 2], [48, 3], [64, 4]]) {
      const testCount = Math.max(48, w * 2);
      writeSuite(tmpDir, testCount);
      assetFetches = 0;
      const r = await runArm({
        label: `mw-v-cache-lp-${w}w(${roots}r)`,
        cmd: 'taskset',
        args: [
          '-c', CPU_SET,
          process.execPath, millwrightBin,
          '--worker-isolation=virtual',
          `--browser-roots=${roots}`,
          '--asset-cache',
          '--lazy-paint',
          'test', '-c', 'playwright.config.mjs',
          `--workers=${w}`,
        ],
        cwd: tmpDir,
        env: baseEnv,
        testCount,
        workers: w,
      });
      allResults.push(r);
      printRow(r, assetFetches);
      if (r.abortedReason) {
        console.log(`  -> Stopping Millwright sweep above ${w}w (${r.abortedReason})`);
        break;
      }
    }
  }

  // 3. Millwright --adaptive at --workers=64 (verifies Rust AIMD holds throughput knee with 0 timeouts)
  if (!onlyPacked) {
    const w = 64;
    const roots = 3;
    const testCount = 128;
    writeSuite(tmpDir, testCount);
    assetFetches = 0;
    const r = await runArm({
      label: `mw-adaptive-64w(${roots}r)`,
      cmd: 'taskset',
      args: [
        '-c', CPU_SET,
        process.execPath, millwrightBin,
        '--worker-isolation=virtual',
        `--browser-roots=${roots}`,
        '--asset-cache',
        '--lazy-paint',
        '--adaptive',
        'test', '-c', 'playwright.config.mjs',
        `--workers=${w}`,
      ],
      cwd: tmpDir,
      env: baseEnv,
      testCount,
      workers: w,
    });
    allResults.push(r);
    printRow(r, assetFetches);
  }

  // 4. Phase 3A: Millwright --pack-renderers + --asset-cache + --lazy-paint sweep
  if (!onlyAdaptive) {
    const customSpec = process.env.MW_PACK_SWEEP;
    const sweepRows = customSpec
      ? customSpec.split(',').map((item) => {
          const [wStr, limStr, rootsStr, adpStr] = item.trim().split(':');
          return [Number(wStr), Number(limStr || 4), Number(rootsStr || 1), adpStr === 'adp'];
        })
      : [[16, 2, 1, false], [32, 2, 1, false], [48, 2, 1, false], [64, 4, 1, false], [64, 2, 1, true]];
    for (const [w, limit, roots, adaptive] of sweepRows) {
      const testCount = Math.max(48, w * 2);
      writeSuite(tmpDir, testCount);
      assetFetches = 0;
      const args = [
        '-c', CPU_SET,
        process.execPath, millwrightBin,
        '--worker-isolation=virtual',
        `--browser-roots=${roots}`,
        '--pack-renderers',
        `--renderer-limit=${limit}`,
        '--asset-cache',
        '--lazy-paint',
      ];
      if (adaptive) args.push('--adaptive');
      args.push('test', '-c', 'playwright.config.mjs', `--workers=${w}`);
      const r = await runArm({
        label: `mw-pack-${roots}b-r${limit}-${w}w${adaptive ? '-adp' : ''}`,
        cmd: 'taskset',
        args,
        cwd: tmpDir,
        env: baseEnv,
        testCount,
        workers: w,
      });
      allResults.push(r);
      printRow(r, assetFetches);
      if (r.abortedReason) break;
    }
  }

  console.log('\n=== Peak PSS Role Breakdown (MiB / proc count) ===');
  for (const r of allResults) {
    const m = r.roleMiB || {};
    const c = r.counts || {};
    console.log(
      `  ${r.label.padEnd(24)} total=${String(r.peakPssMiB).padStart(4)}M | node=${m.node || 0}M(${c.node || 0}) browser=${m.browser || 0}M(${c.browser || 0}) renderer=${m.renderer || 0}M(${c.renderer || 0}) gpu=${m.gpu || 0}M(${c.gpu || 0}) util=${m.utility || 0}M(${c.utility || 0})`,
    );
  }

  srv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch(err => { console.error(err); process.exitCode = 1; });
