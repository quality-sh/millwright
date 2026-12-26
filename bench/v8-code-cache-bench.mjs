#!/usr/bin/env node
// Repeatable benchmark comparing Stock Playwright vs Millwright pooled (--asset-cache --lazy-paint)
// vs Millwright zero-fork V8 bytecode cache (--v8-code-cache --lazy-paint) on a realistic
// JS-heavy interactive SPA (2.5 MiB real executable JS bundle + 600 interactive cards, 32 tests).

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

function readTreePssMiB(rootPid) {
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
    let pssKb = 0;
    while (q.length) {
      const cur = q.shift();
      for (const c of children.get(cur) || []) {
        if (!seen.has(c)) { seen.add(c); q.push(c); }
      }
      try {
        const rollup = fs.readFileSync(`/proc/${cur}/smaps_rollup`, 'utf8');
        const m = rollup.match(/^Pss:\s+(\d+)/m);
        if (m) pssKb += Number(m[1]);
      } catch {}
    }
    return +(pssKb / 1024).toFixed(0);
  } catch {
    return 0;
  }
}

async function runArm(name, cmd, args, cwd, env) {
  const t0 = performance.now();
  let peakPss = 0;
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const timer = setInterval(() => {
    const pss = readTreePssMiB(child.pid);
    if (pss > peakPss) peakPss = pss;
  }, 120);
  const code = await new Promise(resolve => child.on('exit', c => resolve(c ?? 1)));
  clearInterval(timer);
  const sec = +((performance.now() - t0) / 1000).toFixed(2);
  if (code !== 0) {
    console.error(`[FAIL] ${name} exit=${code}\n${out.slice(-1500)}`);
  }
  return { name, code, sec, peakPss };
}

async function main() {
  const chromeBin = resolveChromiumExecutable();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-v8cc-bench-'));

  // Build realistic ~3.0 MiB executable JS bundle (36,000 real functions + interactive DOM mount)
  const parts = ['window.__appReady = false; window.__appSum = 0;\n'];
  for (let i = 0; i < 36000; i++) {
    parts.push(`function mod${i}(a,b){let s=a+b+${i};for(let k=0;k<3;k++){s=(s*31+k)%9973;}return s;}\n`);
  }
  parts.push(`
window.__bootApp = function(testId) {
  let acc = 0;
  for (let i = 0; i < 200; i++) acc += (i * 17) % 97;
  acc += mod0(1,2) + mod5000(3,4) + mod12000(5,6) + mod17999(7,8);
  const root = document.getElementById('app');
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 600; i++) {
    const card = document.createElement('div');
    card.className = 'card';
    card.textContent = 'Card ' + i + ' [' + testId + ']';
    frag.appendChild(card);
  }
  root.appendChild(frag);
  const btn = document.getElementById('action');
  let clicks = 0;
  btn.addEventListener('click', () => {
    clicks++;
    document.getElementById('counter').textContent = String(clicks);
  });
  window.__appSum = acc;
  window.__appReady = true;
};
`);
  const jsBundle = parts.join('');
  const jsMiB = +(Buffer.byteLength(jsBundle) / (1024 * 1024)).toFixed(2);
  const fixedDate = 'Sat, 26 Dec 2026 00:00:00 GMT';

  const srv = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Date': fixedDate,
        'Last-Modified': fixedDate,
      });
      res.end(jsBundle);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><head><style>.card{padding:4px;border:1px solid #ccc;display:inline-block;width:120px;margin:2px;box-shadow:0 1px 2px rgba(0,0,0,.1);}</style></head><body><button id="action">Run</button><span id="counter">0</span><div id="app"></div><script src="/app.js"></script><script>window.__bootApp('live');</script></body></html>`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  // Generate 4 spec files x 8 tests = 32 tests
  const pwPkg = path.join(repoRoot, 'node_modules/@playwright/test/index.mjs');
  for (let f = 0; f < 4; f++) {
    let spec = `import { test, expect } from ${JSON.stringify(pwPkg)};\n`;
    for (let t = 0; t < 8; t++) {
      spec += `
test('spa-f${f}-t${t}', async ({ page }) => {
  await page.goto(${JSON.stringify(baseUrl + '/?id=' + f + '-' + t)}, { waitUntil: 'load' });
  await expect(page.locator('.card')).toHaveCount(600);
  await page.click('#action');
  await page.click('#action');
  await expect(page.locator('#counter')).toHaveText('2');
});
`;
    }
    fs.writeFileSync(path.join(tmpDir, `spa-${f}.spec.mjs`), spec);
  }
  fs.writeFileSync(
    path.join(tmpDir, 'playwright.config.mjs'),
    `export default { testDir: '.', fullyParallel: true, reporter: 'list', use: { launchOptions: ${JSON.stringify(chromeBin ? { executablePath: chromeBin } : {})} } };\n`,
  );

  const baseEnv = { ...process.env, ...(chromeBin ? { CHROME_BIN: chromeBin } : {}) };
  const workers = 4;
  console.log(`Benchmark: 32 interactive SPA tests, ${jsMiB} MiB real JS bundle, 600 cards/test, ${workers} workers (2 vCPUs via taskset -c 0,1)`);

  const arms = [
    ['stock-4w', 'taskset', ['-c', '0,1', stockPlaywrightBin, 'test', '-c', 'playwright.config.mjs', `--workers=${workers}`]],
    ['mw-pooled-lazy-4w', 'taskset', ['-c', '0,1', process.execPath, millwrightBin, '--worker-isolation=virtual', '--browser-roots=2', '--asset-cache', '--lazy-paint', 'test', '-c', 'playwright.config.mjs', `--workers=${workers}`]],
    ['mw-v8cc-lazy-4w', 'taskset', ['-c', '0,1', process.execPath, millwrightBin, '--worker-isolation=virtual', '--v8-code-cache', '--lazy-paint', 'test', '-c', 'playwright.config.mjs', `--workers=${workers}`]],
  ];

  const results = [];
  for (const [name, cmd, args] of arms) {
    const r = await runArm(name, cmd, args, tmpDir, baseEnv);
    results.push(r);
    console.log(`  ${r.name.padEnd(20)} exit=${r.code} wall=${r.sec}s peakPSS=${r.peakPss} MiB`);
  }

  srv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch(err => { console.error(err); process.exitCode = 1; });
