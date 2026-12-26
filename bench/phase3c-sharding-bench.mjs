#!/usr/bin/env node
// Phase 3C Option B (M x K Hybrid Node Sharding) Rigorous Benchmark Harness
//
// Methodological guarantees:
// 1. Disjoint SUT CPU core: mock HTTP SUT server runs as a separate process pinned via
//    `taskset -c 7` (host has 8 cores 0-7), while runner arms run pinned to `0-3` or `0,1`.
//    SUT CPU never competes with runner CPU or contaminates runner process-tree accounting.
// 2. Strict pass validation: requires exitCode === 0, signal === null, complete Playwright
//    JSON report (--reporter=json), errors.length === 0, exact unique passed test count,
//    0 failures, 0 duplicate outcomes, and matching stats before marking any trial valid.
// 3. Controlled sweep: fixed workload, fixed total virtual workers, fixed CPU budget;
//    varies ONLY --node-hosts=M (M = 1, 2, 4) across 4 arms.
// 4. Clean timing vs profiling separation:
//    - 3 clean unprofiled repetitions per (arm, M) — NO --cpu-prof, NO event-loop probe.
//      Interleaved by round (M=1,2,4 x 3 rounds) to cancel thermal/system drift.
//    - 1 separate instrumented run per (arm, M) with per-PID latched /proc CPU accounting
//      and coordinator-only event-loop delay probe.
// 5. Observed process counts: reports actual measured peak OS `type=renderer` and total
//    process counts (never assumes --renderer-limit is a hard cap).
// 6. RAM safety guard: aborts cleanly if whole-tree PSS exceeds 5,500 MiB.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const millwrightBin = path.join(repoRoot, 'packages/millwright/bin/millwright.mjs');

const CLK_TCK = 100; // Linux USER_HZ
const SUT_CPU = process.env.MW_BENCH_SUT_CPU || '7';
const RAM_WATCHDOG_MIB = Number(process.env.MW_RAM_GUARD_MIB || 5500);
const TRIAL_TIMEOUT_MS = Number(process.env.MW_TRIAL_TIMEOUT_MS || 240000);
const CLEAN_REPS = Number(process.env.MW_CLEAN_REPS || 3);
const COOLDOWN_MS = Number(process.env.MW_COOLDOWN_MS || 1500);
const NODE_HOSTS_VALUES = [1, 2, 4];

const ARMS = [
  {
    id: 'arm1-4cpu-chatter-128w',
    label: '4 vCPUs (0-3), chatter, 128w, 256 tests, rendererLimit=8',
    cpuSet: '0-3',
    vcpus: 4,
    workload: 'chatter',
    workers: 128,
    totalTests: 256,
    rendererLimit: 8,
  },
  {
    id: 'arm2-4cpu-spa-io-128w',
    label: '4 vCPUs (0-3), spa-io, 128w, 256 tests, rendererLimit=8',
    cpuSet: '0-3',
    vcpus: 4,
    workload: 'spa-io',
    workers: 128,
    totalTests: 256,
    rendererLimit: 8,
  },
  {
    id: 'arm3-2cpu-spa-io-64w',
    label: '2 vCPUs (0,1), spa-io, 64w, 192 tests, rendererLimit=4',
    cpuSet: '0,1',
    vcpus: 2,
    workload: 'spa-io',
    workers: 64,
    totalTests: 192,
    rendererLimit: 4,
  },
  {
    id: 'arm4-2cpu-chatter-64w',
    label: '2 vCPUs (0,1), chatter, 64w, 192 tests, rendererLimit=4',
    cpuSet: '0,1',
    vcpus: 2,
    workload: 'chatter',
    workers: 64,
    totalTests: 192,
    rendererLimit: 4,
  },
];

// ============================================================================
// Mode 1: Standalone Disjoint-Core Mock HTTP SUT Server (--sut-server)
// ============================================================================
function buildBundleJs() {
  let js = 'window.__SPA_BOOT = function(cards) {\n';
  for (let i = 0; i < 6500; i++) {
    js += `function _m${i}(a,b){return ((a*31+b+${i})%9973);}\n`;
  }
  js += `
    const root = document.getElementById('app');
    let html = '<div class="grid">';
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      html += '<div class="card" data-id="' + c.id + '"><h3>' + c.title + '</h3><span class="val">' + _m0(c.val, i) + '</span></div>';
    }
    html += '</div><button id="approve">Approve</button><div id="status">ready</div>';
    root.innerHTML = html;
    document.getElementById('approve').addEventListener('click', async () => {
      const r = await fetch('/api/approve', { method: 'POST' });
      const d = await r.json();
      document.getElementById('status').textContent = d.status;
    });
  };\n`;
  return Buffer.from(js, 'utf8');
}

function runSutServerProcess() {
  const bundle = buildBundleJs();
  const cards = Array.from({ length: 300 }, (_, i) => ({
    id: i,
    title: `Item #${i}`,
    val: (i * 17) % 1000,
  }));
  const cardsJson = JSON.stringify({ cards });
  const fixedDate = 'Sat, 26 Dec 2026 00:00:00 GMT';
  const chatterHtml = `<!doctype html><html><body>
    <input id="inp" value="" />
    <button id="inc">Inc</button>
    <div id="count">0</div>
    <div id="echo"></div>
    <ul id="list">${Array.from({ length: 30 }, (_, i) => `<li data-row="${i}">row-${i}</li>`).join('')}</ul>
    <script>
      let n = 0;
      document.getElementById('inc').addEventListener('click', () => {
        n++;
        document.getElementById('count').textContent = String(n);
        document.getElementById('echo').textContent = document.getElementById('inp').value + ':' + n;
      });
    </script>
  </body></html>`;
  const spaHtml = `<!doctype html><html><body>
    <div id="app">loading</div>
    <script src="/bundle.js"></script>
    <script>
      (async () => {
        await fetch('/api/session');
        const r = await fetch('/api/cards');
        const d = await r.json();
        window.__SPA_BOOT(d.cards);
      })();
    </script>
  </body></html>`;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (u.pathname === '/bundle.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Date': fixedDate,
        'Last-Modified': fixedDate,
        'Content-Length': bundle.length,
      });
      res.end(bundle);
      return;
    }
    if (u.pathname === '/api/session') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"user":"bench","role":"admin"}');
      }, 500);
      return;
    }
    if (u.pathname === '/api/cards') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(cardsJson);
      }, 500);
      return;
    }
    if (u.pathname === '/api/approve') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"status":"approved"}');
      }, 500);
      return;
    }
    if (u.pathname === '/chatter') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(chatterHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(spaHtml);
  });

  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    process.stdout.write(`READY ${addr.port}\n`);
  });

  const shutdown = () => {
    srv.closeAllConnections?.();
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv.includes('--sut-server')) {
  runSutServerProcess();
} else {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

// ============================================================================
// Mode 2: Benchmark Orchestrator
// ============================================================================

async function spawnPinnedSutServer() {
  const child = spawn(
    'taskset',
    ['-c', SUT_CPU, process.execPath, __filename, '--sut-server'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  const port = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    const onData = (d) => {
      stdoutBuf += d.toString();
      const m = stdoutBuf.match(/^READY\s+(\d+)/m);
      if (m) {
        cleanup();
        resolve(Number(m[1]));
      }
    };
    const onExit = (code, sig) => {
      cleanup();
      reject(new Error(`SUT server exited prematurely (code=${code}, sig=${sig}): ${stderrBuf}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for SUT server READY: ${stderrBuf}`));
    }, 10000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.on('exit', onExit);
  });

  return {
    child,
    pid: child.pid,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    },
  };
}

const ROLES = ['coordinator', 'worker-host', 'browser', 'renderer', 'gpu', 'utility', 'other'];

function classifyCmdline(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  // Ignore transient pre-exec `taskset` cmdline so we latch once Node starts
  if (trimmed === 'taskset' || trimmed.startsWith('taskset ')) return null;
  if (trimmed.includes('millwright.mjs')) return 'coordinator';
  if (trimmed.includes('workerHostEntry.js')) return 'worker-host';
  if (trimmed.includes('type=renderer')) return 'renderer';
  if (trimmed.includes('type=gpu-process')) return 'gpu';
  if (trimmed.includes('type=utility') || trimmed.includes('type=zygote')) return 'utility';
  if (trimmed.includes('headless') || trimmed.includes('chrome')) return 'browser';
  return 'other';
}

class ProcessTreeTracker {
  constructor(rootPid) {
    this.rootPid = rootPid;
    // Map<pid, { role: string | null, cpuSec: number }>
    this.pidInfo = new Map();
    this.knownTreePids = new Set([rootPid]);
    this.peakPssMiB = 0;
    this.peakProcs = 0;
    this.peakRendererProcs = 0;
    this.peakRoleCounts = Object.fromEntries(ROLES.map((r) => [r, 0]));
    this.peakPssRoleMiB = Object.fromEntries(ROLES.map((r) => [r, 0]));
    this.sampleCount = 0;
  }

  sample() {
    this.sampleCount++;
    let entries;
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return { totalPssMiB: 0, procCount: 0, rendererCount: 0 };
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
        const utime = Number(fields[11]);
        const stime = Number(fields[12]);
        const cpuSec = (utime + stime) / CLK_TCK;
        statMap.set(pid, { ppid, pgrp, cpuSec });
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid).push(pid);
      } catch {
        // Process exited mid-scan
      }
    }

    // Collect every currently-alive PID belonging to the runner tree:
    // rootPid + descendants + same process group + any previously seen tree PID still alive
    const q = [];
    const aliveTree = new Set();
    const enqueue = (p) => {
      if (statMap.has(p) && !aliveTree.has(p)) {
        aliveTree.add(p);
        q.push(p);
      }
    };

    enqueue(this.rootPid);
    for (const p of this.knownTreePids) enqueue(p);
    for (const [p, st] of statMap.entries()) {
      if (st.pgrp === this.rootPid) enqueue(p);
    }
    while (q.length > 0) {
      const cur = q.shift();
      for (const c of children.get(cur) || []) enqueue(c);
    }

    let totalPssKb = 0;
    const liveRolePssKb = Object.fromEntries(ROLES.map((r) => [r, 0]));
    const liveRoleCounts = Object.fromEntries(ROLES.map((r) => [r, 0]));

    for (const pid of aliveTree) {
      this.knownTreePids.add(pid);
      let info = this.pidInfo.get(pid);
      if (!info) {
        info = { role: null, cpuSec: 0 };
        this.pidInfo.set(pid, info);
      }

      // Latch role on first non-empty (non-taskset) /proc/<pid>/cmdline so dying PIDs
      // never lose their identity or leak into 'other'
      if (info.role === null) {
        try {
          const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          const detected = classifyCmdline(rawCmd);
          if (detected !== null) info.role = detected;
        } catch {}
      }

      const st = statMap.get(pid);
      if (st && st.cpuSec > info.cpuSec) {
        info.cpuSec = st.cpuSec;
      }

      const effectiveRole = info.role || 'other';
      liveRoleCounts[effectiveRole]++;

      let pssKb = 0;
      try {
        const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const m = rollup.match(/^Pss:\s+(\d+)/m);
        if (m) pssKb = Number(m[1]);
      } catch {}
      totalPssKb += pssKb;
      liveRolePssKb[effectiveRole] += pssKb;
    }

    const totalPssMiB = Math.round(totalPssKb / 1024);
    if (totalPssMiB > this.peakPssMiB) {
      this.peakPssMiB = totalPssMiB;
      for (const r of ROLES) {
        this.peakPssRoleMiB[r] = Math.round(liveRolePssKb[r] / 1024);
      }
    }
    if (aliveTree.size > this.peakProcs) this.peakProcs = aliveTree.size;
    if (liveRoleCounts.renderer > this.peakRendererProcs) {
      this.peakRendererProcs = liveRoleCounts.renderer;
    }
    for (const r of ROLES) {
      if (liveRoleCounts[r] > this.peakRoleCounts[r]) {
        this.peakRoleCounts[r] = liveRoleCounts[r];
      }
    }

    return {
      totalPssMiB,
      procCount: aliveTree.size,
      rendererCount: liveRoleCounts.renderer,
    };
  }

  finalize() {
    const cpuByRoleSec = Object.fromEntries(ROLES.map((r) => [r, 0]));
    let unlatchedPids = 0;
    for (const info of this.pidInfo.values()) {
      const role = info.role || 'other';
      if (info.role === null) unlatchedPids++;
      cpuByRoleSec[role] += info.cpuSec;
    }
    const totalCpuSec = Object.values(cpuByRoleSec).reduce((a, b) => a + b, 0);
    const denom = totalCpuSec > 0 ? totalCpuSec : 1;
    const cpuSharePct = {};
    const roundedCpuByRoleSec = {};
    for (const r of ROLES) {
      roundedCpuByRoleSec[r] = Number(cpuByRoleSec[r].toFixed(2));
      cpuSharePct[r] = Number(((cpuByRoleSec[r] / denom) * 100).toFixed(1));
    }
    const nodeCpuSec = Number((cpuByRoleSec.coordinator + cpuByRoleSec['worker-host']).toFixed(2));
    const chromiumCpuSec = Number(
      (cpuByRoleSec.browser + cpuByRoleSec.renderer + cpuByRoleSec.gpu + cpuByRoleSec.utility).toFixed(2),
    );

    return {
      sampleCount: this.sampleCount,
      totalTrackedPids: this.pidInfo.size,
      unlatchedPids,
      peakPssMiB: this.peakPssMiB,
      peakProcs: this.peakProcs,
      peakRendererProcs: this.peakRendererProcs,
      peakRoleCounts: { ...this.peakRoleCounts },
      peakPssRoleMiB: { ...this.peakPssRoleMiB },
      totalCpuSec: Number(totalCpuSec.toFixed(2)),
      nodeCpuSec,
      chromiumCpuSec,
      cpuByRoleSec: roundedCpuByRoleSec,
      cpuSharePct,
    };
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(2));
}

function parseJsonReportStrict(raw, expectedTestCount) {
  const durations = [];
  const outcomesByTest = new Map();
  let passed = 0;
  let failed = 0;
  let duplicateOutcomes = 0;
  let reportComplete = false;
  let topLevelErrors = 0;
  let statsMatch = false;
  let stats = null;

  const startIdx = raw.indexOf('{');
  const endIdx = raw.lastIndexOf('}');
  if (startIdx < 0 || endIdx <= startIdx) {
    return {
      reportComplete,
      topLevelErrors,
      passed,
      failed,
      uniqueTotal: 0,
      duplicateOutcomes,
      statsMatch,
      stats,
      p50Ms: 0,
      p95Ms: 0,
    };
  }

  try {
    const json = JSON.parse(raw.slice(startIdx, endIdx + 1));
    if (!json || !Array.isArray(json.suites) || typeof json.stats !== 'object' || json.stats === null) {
      return {
        reportComplete: false,
        topLevelErrors: 0,
        passed: 0,
        failed: 0,
        uniqueTotal: 0,
        duplicateOutcomes: 0,
        statsMatch: false,
        stats: null,
        p50Ms: 0,
        p95Ms: 0,
      };
    }

    reportComplete = true;
    topLevelErrors = Array.isArray(json.errors) ? json.errors.length : -1;
    stats = json.stats;

    function walk(suite) {
      for (const spec of suite.specs || []) {
        for (const t of spec.tests || []) {
          const testKey = `${spec.file || ''}:${spec.line || 0}:${spec.title || ''}`;
          const results = Array.isArray(t.results) ? t.results : [];
          if (results.length > 1) {
            duplicateOutcomes += results.length - 1;
          }
          const finalResult = results[results.length - 1];
          const status = finalResult?.status || 'missing';
          if (typeof finalResult?.duration === 'number') {
            durations.push(finalResult.duration);
          }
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

    statsMatch =
      stats.expected === expectedTestCount &&
      (stats.unexpected || 0) === 0 &&
      (stats.flaky || 0) === 0 &&
      (stats.skipped || 0) === 0;
  } catch {
    reportComplete = false;
  }

  durations.sort((a, b) => a - b);
  return {
    reportComplete,
    topLevelErrors,
    passed,
    failed,
    uniqueTotal: outcomesByTest.size,
    duplicateOutcomes,
    statsMatch,
    stats,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
  };
}

function writeArmFixtures(armDir, arm, baseUrl, chromeBin) {
  fs.mkdirSync(armDir, { recursive: true });
  const specsDir = path.join(armDir, 'specs');
  fs.mkdirSync(specsDir, { recursive: true });

  fs.writeFileSync(
    path.join(armDir, 'playwright.config.mjs'),
    `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'specs',
  timeout: 90000,
  retries: 0,
  workers: ${arm.workers},
  reporter: 'json',
  use: {
    baseURL: ${JSON.stringify(baseUrl)},
    launchOptions: { ${chromeBin ? `executablePath: ${JSON.stringify(chromeBin)}` : ''} },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
`,
  );

  const fileCount = Math.min(arm.workers, arm.totalTests);
  const testsPerFile = Math.ceil(arm.totalTests / fileCount);
  let created = 0;

  for (let f = 0; f < fileCount && created < arm.totalTests; f++) {
    let code = `import { test, expect } from '@playwright/test';\ntest.describe.configure({ mode: 'parallel' });\n`;
    for (let k = 0; k < testsPerFile && created < arm.totalTests; k++, created++) {
      if (arm.workload === 'spa-io') {
        code += `test('spa-${created}', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveText('ready');
  await expect(page.locator('.card')).toHaveCount(300);
  await page.click('#approve');
  await expect(page.locator('#status')).toHaveText('approved');
});\n`;
      } else {
        code += `test('chatter-${created}', async ({ page }) => {
  await page.goto('/chatter');
  const inp = page.locator('#inp');
  const inc = page.locator('#inc');
  const count = page.locator('#count');
  const echo = page.locator('#echo');
  for (let step = 1; step <= 8; step++) {
    await inp.fill('v' + step);
    await inc.click();
    await expect(count).toHaveText(String(step));
    await expect(echo).toHaveText('v' + step + ':' + step);
  }
  const rows = await page.locator('#list li').count();
  expect(rows).toBe(30);
  const sum = await page.evaluate(() => document.querySelectorAll('#list li').length);
  expect(sum).toBe(30);
});\n`;
      }
    }
    fs.writeFileSync(path.join(specsDir, `s-${f}.spec.mjs`), code);
  }
}

function writeCoordinatorProbeScript(probeScriptPath) {
  fs.writeFileSync(
    probeScriptPath,
    `'use strict';
// Instrument ONLY the coordinator process, never forked workerHostEntry or Playwright loaders
if (process.env.MILLWRIGHT_WORKER_HOST_ID !== undefined) return;
if (!process.argv.some((a) => String(a).includes('millwright.mjs'))) return;

const fs = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const outFile = process.env.MW_BENCH_EL_PROBE_OUT;
if (!outFile) return;

const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
const t0 = process.hrtime.bigint();
const c0 = process.cpuUsage();

process.on('exit', () => {
  try {
    h.disable();
    const c = process.cpuUsage(c0);
    const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
    fs.writeFileSync(outFile, JSON.stringify({
      pid: process.pid,
      wallMs: Math.round(wallMs),
      userMs: Math.round(c.user / 1000),
      sysMs: Math.round(c.system / 1000),
      cpuSec: Number(((c.user + c.system) / 1e6).toFixed(2)),
      elP50Ms: Number((h.percentile(50) / 1e6).toFixed(2)),
      elP95Ms: Number((h.percentile(95) / 1e6).toFixed(2)),
      elP99Ms: Number((h.percentile(99) / 1e6).toFixed(2)),
      elMaxMs: Number((h.max / 1e6).toFixed(2)),
    }));
  } catch {}
});
`,
  );
}

async function runSingleTrial({
  arm,
  nodeHosts,
  armDir,
  chromeBin,
  instrumented,
  probeScriptPath,
  probeOutPath,
  tag,
}) {
  if (probeOutPath && fs.existsSync(probeOutPath)) {
    fs.rmSync(probeOutPath, { force: true });
  }

  const nodeArgs = [];
  if (instrumented) {
    nodeArgs.push('--require', probeScriptPath);
  }

  const tasksetArgs = [
    '-c',
    arm.cpuSet,
    process.execPath,
    ...nodeArgs,
    millwrightBin,
    '--no-config',
    '--worker-isolation=virtual',
    `--node-hosts=${nodeHosts}`,
    '--pack-renderers',
    '--pack-origin-mode=passthrough',
    '--pack-host-invariant-assets',
    `--renderer-limit=${arm.rendererLimit}`,
    '--asset-cache',
    '--lazy-paint',
    'test',
    '-c',
    path.join(armDir, 'playwright.config.mjs'),
    `--workers=${arm.workers}`,
    '--reporter=json',
  ];

  const env = {
    ...process.env,
    ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
  };
  delete env.MW_BENCH_EL_PROBE_OUT;
  delete env.NODE_OPTIONS;
  if (instrumented) {
    env.MW_BENCH_EL_PROBE_OUT = probeOutPath;
  }

  const t0 = performance.now();
  const child = spawn('taskset', tasksetArgs, {
    cwd: armDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const tracker = new ProcessTreeTracker(child.pid);
  let abortedReason = null;

  const killTree = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  };

  const sampleIntervalMs = instrumented ? 100 : 200;
  const pollTimer = setInterval(() => {
    const s = tracker.sample();
    if (s.totalPssMiB > RAM_WATCHDOG_MIB) {
      abortedReason = `RAM_GUARD(>${RAM_WATCHDOG_MIB}MiB, hit ${s.totalPssMiB}MiB)`;
      killTree();
    }
  }, sampleIntervalMs);

  const timeoutHandle = setTimeout(() => {
    abortedReason = `TIMEOUT(${Math.round(TRIAL_TIMEOUT_MS / 1000)}s)`;
    killTree();
  }, TRIAL_TIMEOUT_MS);

  const { exitCode, signal } = await new Promise((resolve) => {
    child.on('exit', (code, sig) => resolve({ exitCode: code, signal: sig }));
  });
  clearInterval(pollTimer);
  clearTimeout(timeoutHandle);
  // One final sample in case processes are still tearing down
  tracker.sample();

  const wallSec = Number(((performance.now() - t0) / 1000).toFixed(2));
  const testsPerMin = Number(((arm.totalTests / wallSec) * 60).toFixed(1));
  const report = parseJsonReportStrict(stdout, arm.totalTests);
  const tree = tracker.finalize();

  let coordinatorProbe = null;
  if (instrumented && probeOutPath && fs.existsSync(probeOutPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(probeOutPath, 'utf8'));
      coordinatorProbe = {
        ...parsed,
        pidMatchesRoot: parsed.pid === child.pid,
      };
    } catch {}
  }

  const validationFailures = [];
  if (exitCode !== 0) validationFailures.push(`exitCode=${exitCode}`);
  if (signal !== null) validationFailures.push(`signal=${signal}`);
  if (abortedReason) validationFailures.push(`aborted=${abortedReason}`);
  if (!report.reportComplete) validationFailures.push('incompleteJsonReport');
  if (report.topLevelErrors !== 0) validationFailures.push(`topLevelErrors=${report.topLevelErrors}`);
  if (report.passed !== arm.totalTests) validationFailures.push(`passed=${report.passed}/${arm.totalTests}`);
  if (report.failed !== 0) validationFailures.push(`failed=${report.failed}`);
  if (report.uniqueTotal !== arm.totalTests) validationFailures.push(`uniqueTotal=${report.uniqueTotal}/${arm.totalTests}`);
  if (report.duplicateOutcomes !== 0) validationFailures.push(`duplicateOutcomes=${report.duplicateOutcomes}`);
  if (!report.statsMatch) validationFailures.push('statsMismatch');
  if (instrumented && !coordinatorProbe) validationFailures.push('missingCoordinatorProbe');
  if (instrumented && coordinatorProbe && !coordinatorProbe.pidMatchesRoot) {
    validationFailures.push(`probePidMismatch(${coordinatorProbe.pid}!=${child.pid})`);
  }

  const valid = validationFailures.length === 0;

  return {
    tag,
    nodeHosts,
    instrumented,
    valid,
    validationFailures,
    exitCode,
    signal,
    abortedReason,
    wallSec,
    testsPerMin,
    peakPssMiB: tree.peakPssMiB,
    peakRendererProcs: tree.peakRendererProcs,
    peakTotalProcs: tree.peakProcs,
    peakRoleCounts: tree.peakRoleCounts,
    peakPssRoleMiB: tree.peakPssRoleMiB,
    testDurationP50Ms: report.p50Ms,
    testDurationP95Ms: report.p95Ms,
    reportSummary: {
      passed: report.passed,
      failed: report.failed,
      uniqueTotal: report.uniqueTotal,
      topLevelErrors: report.topLevelErrors,
      duplicateOutcomes: report.duplicateOutcomes,
      statsMatch: report.statsMatch,
    },
    ...(instrumented
      ? {
          coordinatorProbe,
          treeCpu: {
            totalCpuSec: tree.totalCpuSec,
            nodeCpuSec: tree.nodeCpuSec,
            chromiumCpuSec: tree.chromiumCpuSec,
            cpuByRoleSec: tree.cpuByRoleSec,
            cpuSharePct: tree.cpuSharePct,
            totalTrackedPids: tree.totalTrackedPids,
            unlatchedPids: tree.unlatchedPids,
          },
        }
      : {}),
    stderrTail: !valid ? stderr.slice(-800) : '',
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const chromeBin = resolveChromiumExecutable();
  const tmpRoot = path.join(repoRoot, 'bench/.tmp-sharding-bench');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });

  const probeScriptPath = path.join(tmpRoot, 'el-probe.cjs');
  writeCoordinatorProbeScript(probeScriptPath);

  console.error(`[bench] Starting disjoint SUT HTTP server pinned to CPU ${SUT_CPU}...`);
  const sut = await spawnPinnedSutServer();
  console.error(`[bench] SUT ready on ${sut.baseUrl} (pid=${sut.pid}, cpu=${SUT_CPU})`);
  console.error(`[bench] RAM guard=${RAM_WATCHDOG_MIB} MiB, cleanReps=${CLEAN_REPS}, M=[${NODE_HOSTS_VALUES.join(',')}]`);

  const startedAt = new Date().toISOString();
  const armResults = [];

  try {
    for (const arm of ARMS) {
      console.error(`\n====================================================================`);
      console.error(`[arm] ${arm.id}: ${arm.label}`);
      console.error(`====================================================================`);

      const armDir = path.join(tmpRoot, arm.id);
      writeArmFixtures(armDir, arm, sut.baseUrl, chromeBin);

      const cleanByM = Object.fromEntries(NODE_HOSTS_VALUES.map((m) => [m, []]));
      const instByM = {};

      // 3 clean unprofiled repetitions, interleaved across M=1,2,4 per round
      for (let rep = 1; rep <= CLEAN_REPS; rep++) {
        for (const m of NODE_HOSTS_VALUES) {
          const tag = `${arm.id}:M=${m}:clean-${rep}`;
          process.stderr.write(`  [clean ${rep}/${CLEAN_REPS}] M=${m} ... `);
          const trial = await runSingleTrial({
            arm,
            nodeHosts: m,
            armDir,
            chromeBin,
            instrumented: false,
            probeScriptPath,
            probeOutPath: null,
            tag,
          });
          cleanByM[m].push(trial);
          console.error(
            `${trial.valid ? 'PASS' : 'FAIL(' + trial.validationFailures.join(',') + ')'} ` +
              `wall=${trial.wallSec}s rate=${trial.testsPerMin}/m pss=${trial.peakPssMiB}MiB ` +
              `renderers=${trial.peakRendererProcs} procs=${trial.peakTotalProcs} ` +
              `p50=${trial.testDurationP50Ms}ms p95=${trial.testDurationP95Ms}ms`,
          );
          if (!trial.valid && trial.stderrTail) {
            console.error(`    stderr: ${trial.stderrTail.replace(/\n/g, ' | ')}`);
          }
          await sleep(COOLDOWN_MS);
        }
      }

      // 1 separate instrumented run per M
      for (const m of NODE_HOSTS_VALUES) {
        const tag = `${arm.id}:M=${m}:instrumented`;
        const probeOutPath = path.join(armDir, `el-probe-m${m}.json`);
        process.stderr.write(`  [instr 1/1] M=${m} ... `);
        const trial = await runSingleTrial({
          arm,
          nodeHosts: m,
          armDir,
          chromeBin,
          instrumented: true,
          probeScriptPath,
          probeOutPath,
          tag,
        });
        instByM[m] = trial;
        const p = trial.coordinatorProbe;
        const cpu = trial.treeCpu?.cpuByRoleSec || {};
        console.error(
          `${trial.valid ? 'PASS' : 'FAIL(' + trial.validationFailures.join(',') + ')'} ` +
            `wall=${trial.wallSec}s pss=${trial.peakPssMiB}MiB renderers=${trial.peakRendererProcs} ` +
            `EL(p50/p95/p99/max)=${p ? `${p.elP50Ms}/${p.elP95Ms}/${p.elP99Ms}/${p.elMaxMs}ms` : 'n/a'} ` +
            `CPU(coord=${cpu.coordinator}s,hosts=${cpu['worker-host']}s,chrome=${trial.treeCpu?.chromiumCpuSec}s,other=${cpu.other}s,unlatched=${trial.treeCpu?.unlatchedPids})`,
        );
        if (!trial.valid && trial.stderrTail) {
          console.error(`    stderr: ${trial.stderrTail.replace(/\n/g, ' | ')}`);
        }
        await sleep(COOLDOWN_MS);
      }

      // Compute summary per M for this arm
      const summaryByM = {};
      for (const m of NODE_HOSTS_VALUES) {
        const validClean = cleanByM[m].filter((t) => t.valid);
        const walls = validClean.map((t) => t.wallSec);
        const rates = validClean.map((t) => t.testsPerMin);
        const pssVals = validClean.map((t) => t.peakPssMiB);
        const rendVals = validClean.map((t) => t.peakRendererProcs);
        const procVals = validClean.map((t) => t.peakTotalProcs);
        const p50Vals = validClean.map((t) => t.testDurationP50Ms);
        const p95Vals = validClean.map((t) => t.testDurationP95Ms);

        const medWall = walls.length ? median(walls) : null;
        const medRate = medWall ? Number(((arm.totalTests / medWall) * 60).toFixed(1)) : null;

        summaryByM[m] = {
          nodeHosts: m,
          validCleanReps: validClean.length,
          totalCleanReps: cleanByM[m].length,
          wallSec: walls.length
            ? {
                median: medWall,
                min: Math.min(...walls),
                max: Math.max(...walls),
                values: walls,
              }
            : null,
          testsPerMin: rates.length
            ? {
                median: medRate,
                min: Math.min(...rates),
                max: Math.max(...rates),
              }
            : null,
          speedupVsM1: null, // filled once M=1 is available
          peakPssMiB: pssVals.length
            ? { median: Math.round(median(pssVals)), max: Math.max(...pssVals), values: pssVals }
            : null,
          peakRendererProcs: rendVals.length
            ? { median: Math.round(median(rendVals)), max: Math.max(...rendVals), values: rendVals }
            : null,
          peakTotalProcs: procVals.length
            ? { median: Math.round(median(procVals)), max: Math.max(...procVals), values: procVals }
            : null,
          testDurationMs: p50Vals.length
            ? { p50Median: Math.round(median(p50Vals)), p95Median: Math.round(median(p95Vals)) }
            : null,
          instrumented: instByM[m],
        };
      }

      const m1MedWall = summaryByM[1]?.wallSec?.median;
      if (m1MedWall) {
        for (const m of NODE_HOSTS_VALUES) {
          const med = summaryByM[m]?.wallSec?.median;
          if (med) {
            summaryByM[m].speedupVsM1 = Number((m1MedWall / med).toFixed(3));
          }
        }
      }

      armResults.push({
        arm,
        summaryByM,
        cleanTrialsByM: cleanByM,
      });

      // Print compact summary table for this arm immediately
      console.error(`\n  --- Summary: ${arm.label} ---`);
      for (const m of NODE_HOSTS_VALUES) {
        const s = summaryByM[m];
        const inst = s.instrumented;
        const p = inst.coordinatorProbe;
        const cpu = inst.treeCpu?.cpuByRoleSec || {};
        console.error(
          `  M=${m}: valid=${s.validCleanReps}/${s.totalCleanReps} ` +
            `wall=${s.wallSec?.median}s [${s.wallSec?.min}-${s.wallSec?.max}] ` +
            `rate=${s.testsPerMin?.median}/m speedup=${s.speedupVsM1}x ` +
            `pss=${s.peakPssMiB?.median}MiB (max ${s.peakPssMiB?.max}) ` +
            `obsRenderers=${s.peakRendererProcs?.median} (max ${s.peakRendererProcs?.max}) ` +
            `obsProcs=${s.peakTotalProcs?.median} ` +
            `ELp95/max=${p ? `${p.elP95Ms}/${p.elMaxMs}ms` : 'n/a'} ` +
            `CPU(coord=${cpu.coordinator}s,wh=${cpu['worker-host']}s,cr=${inst.treeCpu?.chromiumCpuSec}s)`,
        );
      }
    }
  } finally {
    await sut.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    console.error(`\n[bench] Cleaned up SUT server and ${tmpRoot}`);
  }

  const output = {
    meta: {
      benchmark: 'phase3c-option-b-sharding-bench',
      startedAt,
      finishedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpuModel: os.cpus()[0]?.model || 'unknown',
      logicalCpus: os.cpus().length,
      totalMemMiB: Math.round(os.totalmem() / (1024 * 1024)),
      sutCpuPin: SUT_CPU,
      cleanRepsPerCell: CLEAN_REPS,
      ramWatchdogMiB: RAM_WATCHDOG_MIB,
      nodeHostsValues: NODE_HOSTS_VALUES,
      fixedFlags: [
        '--no-config',
        '--worker-isolation=virtual',
        '--pack-renderers',
        '--pack-origin-mode=passthrough',
        '--pack-host-invariant-assets',
        '--asset-cache',
        '--lazy-paint',
      ],
    },
    arms: armResults,
  };

  const outPath = path.join(repoRoot, 'bench/results/phase3c-sharding-bench.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
  console.log(`Saved sharding benchmark results to ${outPath}`);
}
