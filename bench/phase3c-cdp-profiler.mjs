#!/usr/bin/env node
// Phase 3C Empirical Evaluation: Native Rust CDP Transport Bottleneck Profiler
//
// Measures exact Node.js single-thread CPU breakdown (via V8 --cpu-prof), event-loop delay
// (p50/p95/p99/max), and Node vs Chromium CPU/PSS share at 64w and 128w across two workloads:
//   A. I/O-bound SPA (3 x 500ms API wait + 0.92 MiB JS + 300 DOM cards)
//   B. CDP-Chatter-Heavy UI (25 rapid Playwright CDP commands per test, 0ms API sleep)
//
// Zero production code changes: injects a tiny event-loop probe via --require and parses
// V8's .cpuprofile samples into exact architectural buckets.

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
const chromeBin = resolveChromiumExecutable();

const CLK_TCK = 100; // Linux USER_HZ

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

function startServer() {
  const bundle = buildBundleJs();
  const cards = Array.from({ length: 300 }, (_, i) => ({ id: i, title: `Item #${i}`, val: (i * 17) % 1000 }));
  const cardsJson = JSON.stringify({ cards });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (u.pathname === '/bundle.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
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
      res.end(`<!doctype html><html><body>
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
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><body>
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
    </body></html>`);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, port: srv.address().port, baseUrl: `http://127.0.0.1:${srv.address().port}` });
    });
  });
}

function sampleTreeCpuAndPss(rootPid) {
  const pids = fs.readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(Number);
  const children = new Map();
  const stats = new Map();
  for (const p of pids) {
    try {
      const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
      const rp = st.lastIndexOf(')');
      const fields = st.slice(rp + 2).split(' ');
      const ppid = Number(fields[1]);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      stats.set(p, { ppid, cpuSec: (utime + stime) / CLK_TCK });
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(p);
    } catch {}
  }
  const q = [rootPid];
  const seen = new Set(q);
  const cpuByRole = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };
  let totalPssKb = 0;
  while (q.length) {
    const cur = q.shift();
    for (const c of children.get(cur) || []) if (!seen.has(c)) { seen.add(c); q.push(c); }
    let role = 'other';
    try {
      const cmd = fs.readFileSync(`/proc/${cur}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes('type=renderer')) role = 'renderer';
      else if (cmd.includes('type=gpu-process')) role = 'gpu';
      else if (cmd.includes('type=utility') || cmd.includes('type=zygote')) role = 'utility';
      else if (cmd.includes('headless') || cmd.includes('chrome')) role = 'browser';
      else if (cmd.includes('node')) role = 'node';
    } catch {}
    const st = stats.get(cur);
    if (st) cpuByRole[role] += st.cpuSec;
    try {
      const r = fs.readFileSync(`/proc/${cur}/smaps_rollup`, 'utf8');
      const m = r.match(/^Pss:\s+(\d+)/m);
      if (m) totalPssKb += Number(m[1]);
    } catch {}
  }
  return { cpuByRole, totalPssMiB: Math.round(totalPssKb / 1024), procCount: seen.size };
}

function classifyFrame(cf) {
  const fn = cf.functionName || '';
  const url = cf.url || '';
  if (fn === '(idle)') return 'idle';
  if (fn === '(program)') return 'native_program';
  if (fn === '(garbage collector)') return 'v8_gc';
  if (url.includes('lazyPaintDriver')) return 'mw_lazy_paint';
  if (url.includes('assetCache') || url.includes('syntheticOriginRouter') || url.startsWith('node:_http_') || url.startsWith('node:http')) {
    return 'http_proxy_and_router';
  }
  if (url.includes('packedRendererPool') || url.includes('asyncContext') || url.includes('warmPool') || url.includes('patchLoader') || url.includes('runtimeBootstrap') || url.includes('configLoader')) {
    return 'mw_virtual_and_pack';
  }
  if (url.includes('pipeTransport') || url.includes('crConnection') || url.includes('transport') || fn === 'parse' || fn === 'stringify' || fn === 'JSON.parse' || fn === 'JSON.stringify') {
    return 'cdp_transport_json';
  }
  if (url.includes('playwright-core/lib/server/dispatchers') || url.includes('playwright-core/lib/client/channelOwner') || url.includes('playwright-core/lib/client/connection')) {
    return 'pw_rpc_channel';
  }
  if (url.includes('playwright-core/lib/server/chromium') || url.includes('playwright-core/lib/server/')) {
    return 'pw_server_core';
  }
  if (url.includes('playwright-core/lib/client/')) {
    return 'pw_client_core';
  }
  if (url.includes('playwright/lib/')) {
    return 'pw_test_runner';
  }
  if (url.startsWith('node:net') || url.startsWith('node:stream') || url.startsWith('node:internal/streams') || url.startsWith('node:buffer')) {
    return 'node_stream_net_io';
  }
  return 'other';
}

function analyzeCpuProfile(profPath) {
  const prof = JSON.parse(fs.readFileSync(profPath, 'utf8'));
  const nodes = new Map();
  for (const n of prof.nodes || []) nodes.set(n.id, n);
  const samples = prof.samples || [];
  const deltas = prof.timeDeltas || [];
  const totalsUs = {};
  const topFns = new Map();

  for (let i = 0; i < samples.length; i++) {
    const dt = Math.max(0, deltas[i] || 0);
    const n = nodes.get(samples[i]);
    if (!n) continue;
    const cf = n.callFrame || {};
    const bucket = classifyFrame(cf);
    totalsUs[bucket] = (totalsUs[bucket] || 0) + dt;
    if (bucket !== 'idle') {
      const key = `${cf.functionName || '(anon)'} @ ${(cf.url || 'native').split('/').slice(-2).join('/')}:${cf.lineNumber || 0}`;
      topFns.set(key, (topFns.get(key) || 0) + dt);
    }
  }

  const activeUs = Object.entries(totalsUs)
    .filter(([k]) => k !== 'idle')
    .reduce((a, [, v]) => a + v, 0) || 1;
  const totalUs = activeUs + (totalsUs.idle || 0);

  const activePct = {};
  for (const [k, v] of Object.entries(totalsUs)) {
    if (k === 'idle') continue;
    activePct[k] = Number(((v / activeUs) * 100).toFixed(1));
  }
  const top10 = Array.from(topFns.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([k, v]) => ({ fn: k, pctActive: Number(((v / activeUs) * 100).toFixed(1)), ms: Math.round(v / 1000) }));

  return {
    activeMs: Math.round(activeUs / 1000),
    idleMs: Math.round((totalsUs.idle || 0) / 1000),
    nodeCpuUtilizationPct: Number(((activeUs / totalUs) * 100).toFixed(1)),
    activePct,
    top10,
  };
}

async function runScenario({ name, workload, workers, totalTests, cpuSet, rendererLimit, baseUrl }) {
  const tmpBase = path.join(repoRoot, 'bench/.tmp-phase3c');
  fs.mkdirSync(tmpBase, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpBase, `${name}-`));
  const profDir = path.join(workDir, 'prof');
  fs.mkdirSync(profDir, { recursive: true });
  const probeOut = path.join(workDir, 'el-probe.json');
  const probeScript = path.join(workDir, 'el-probe.cjs');

  fs.writeFileSync(probeScript, `
const fs = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
const t0 = process.hrtime.bigint();
const c0 = process.cpuUsage();
process.on('exit', () => {
  h.disable();
  const c = process.cpuUsage(c0);
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
    wallMs: Math.round(wallMs),
    userMs: Math.round(c.user / 1000),
    sysMs: Math.round(c.system / 1000),
    elP50Ms: Number((h.percentile(50) / 1e6).toFixed(2)),
    elP95Ms: Number((h.percentile(95) / 1e6).toFixed(2)),
    elP99Ms: Number((h.percentile(99) / 1e6).toFixed(2)),
    elMaxMs: Number((h.max / 1e6).toFixed(2)),
  }));
});
`);

  // Write Playwright config + spec files
  fs.writeFileSync(path.join(workDir, 'playwright.config.mjs'), `
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'specs',
  timeout: 60000,
  retries: 0,
  workers: ${workers},
  reporter: 'line',
  use: {
    baseURL: ${JSON.stringify(baseUrl)},
    launchOptions: { ${chromeBin ? `executablePath: ${JSON.stringify(chromeBin)}` : ''} },
    trace: 'off', video: 'off', screenshot: 'off',
  },
});
`);
  const specsDir = path.join(workDir, 'specs');
  fs.mkdirSync(specsDir, { recursive: true });
  const files = Math.min(workers, totalTests);
  const testsPerFile = Math.ceil(totalTests / files);
  let created = 0;
  for (let f = 0; f < files && created < totalTests; f++) {
    let code = `import { test, expect } from '@playwright/test';\ntest.describe.configure({ mode: 'parallel' });\n`;
    for (let k = 0; k < testsPerFile && created < totalTests; k++, created++) {
      if (workload === 'spa-io') {
        code += `test('spa-${created}', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#status')).toHaveText('ready');
  await expect(page.locator('.card')).toHaveCount(300);
  await page.click('#approve');
  await expect(page.locator('#status')).toHaveText('approved');
});\n`;
      } else {
        // 25+ rapid Playwright CDP round-trips per test, zero artificial API sleep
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

  const args = [
    '-c', cpuSet,
    process.execPath,
    '--cpu-prof', `--cpu-prof-dir=${profDir}`,
    '--require', probeScript,
    millwrightBin,
    '--no-config',
    '--worker-isolation=virtual',
    '--pack-renderers',
    '--pack-origin-mode=passthrough',
    '--pack-host-invariant-assets',
    `--renderer-limit=${rendererLimit}`,
    '--asset-cache',
    '--lazy-paint',
    'test',
    '-c', path.join(workDir, 'playwright.config.mjs'),
    `--workers=${workers}`,
  ];

  const t0 = Date.now();
  const child = spawn('taskset', args, {
    cwd: workDir,
    env: { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString(); });
  child.stderr.on('data', d => { stderr += d.toString(); });

  let peakPssMiB = 0;
  let peakProcs = 0;
  let lastCpu = { node: 0, browser: 0, renderer: 0, gpu: 0, utility: 0, other: 0 };
  const timer = setInterval(() => {
    const s = sampleTreeCpuAndPss(child.pid);
    if (s.totalPssMiB > peakPssMiB) peakPssMiB = s.totalPssMiB;
    if (s.procCount > peakProcs) peakProcs = s.procCount;
    for (const k of Object.keys(lastCpu)) {
      if (s.cpuByRole[k] > lastCpu[k]) lastCpu[k] = s.cpuByRole[k];
    }
  }, 200);

  const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 1)));
  clearInterval(timer);
  const wallSec = (Date.now() - t0) / 1000;

  const probe = fs.existsSync(probeOut) ? JSON.parse(fs.readFileSync(probeOut, 'utf8')) : null;
  const profFiles = fs.readdirSync(profDir).filter(f => f.endsWith('.cpuprofile'));
  const cpuProf = profFiles.length > 0 ? analyzeCpuProfile(path.join(profDir, profFiles[0])) : null;

  const totalCpu = Object.values(lastCpu).reduce((a, b) => a + b, 0) || 1;
  const cpuSharePct = {};
  for (const [k, v] of Object.entries(lastCpu)) {
    cpuSharePct[k] = Number(((v / totalCpu) * 100).toFixed(1));
  }

  fs.rmSync(workDir, { recursive: true, force: true });

  return {
    name,
    workload,
    cpuSet,
    workers,
    totalTests,
    rendererLimit,
    exitCode,
    wallSec: Number(wallSec.toFixed(2)),
    testsPerMin: Number(((totalTests / wallSec) * 60).toFixed(1)),
    peakPssMiB,
    peakProcs,
    nodeProbe: probe,
    treeCpuSec: Object.fromEntries(Object.entries(lastCpu).map(([k, v]) => [k, Number(v.toFixed(2))])),
    treeCpuSharePct: cpuSharePct,
    v8Profile: cpuProf,
    tailErr: exitCode !== 0 ? (stdout + '\n' + stderr).slice(-600) : '',
  };
}

async function main() {
  const { srv, baseUrl } = await startServer();
  const scenarios = [
    { name: 'spa-io-64w-2cpu', workload: 'spa-io', workers: 64, totalTests: 128, cpuSet: '0,1', rendererLimit: 4, baseUrl },
    { name: 'spa-io-128w-4cpu', workload: 'spa-io', workers: 128, totalTests: 256, cpuSet: '0-3', rendererLimit: 8, baseUrl },
    { name: 'chatter-64w-4cpu', workload: 'chatter', workers: 64, totalTests: 128, cpuSet: '0-3', rendererLimit: 8, baseUrl },
    { name: 'chatter-128w-4cpu', workload: 'chatter', workers: 128, totalTests: 128, cpuSet: '0-3', rendererLimit: 8, baseUrl },
  ];

  const results = [];
  try {
    for (const sc of scenarios) {
      console.error(`\n>>> Running ${sc.name} (${sc.workload}, ${sc.workers}w, ${sc.totalTests} tests, cpus=${sc.cpuSet})...`);
      const res = await runScenario(sc);
      results.push(res);
      console.error(`    exit=${res.exitCode} wall=${res.wallSec}s rate=${res.testsPerMin}/m pss=${res.peakPssMiB}MiB procs=${res.peakProcs}`);
      if (res.nodeProbe) {
        console.error(`    nodeCPU=${res.nodeProbe.userMs + res.nodeProbe.sysMs}ms (util=${res.v8Profile?.nodeCpuUtilizationPct}%) EL p50=${res.nodeProbe.elP50Ms}ms p95=${res.nodeProbe.elP95Ms}ms p99=${res.nodeProbe.elP99Ms}ms max=${res.nodeProbe.elMaxMs}ms`);
      }
      console.error(`    treeCPU share:`, JSON.stringify(res.treeCpuSharePct));
      console.error(`    V8 active buckets (%):`, JSON.stringify(res.v8Profile?.activePct));
      if (res.exitCode !== 0) {
        console.error('    ERR:', res.tailErr);
      }
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }

  const outPath = path.join(repoRoot, 'bench/results/phase3c-cdp-profile.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n');
  console.log(`\nSaved full profile to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
