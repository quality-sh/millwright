import crypto from 'node:crypto';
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
const cfgPath = path.join(__dirname, 'playwright-millwright.config.mjs');
const dogfoodCfgPath = path.join(__dirname, 'dogfood', 'playwright.config.ts');
const chromeBin = resolveChromiumExecutable();

function runProcess(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd || __dirname,
      env: {
        ...process.env,
        ...(chromeBin ? { CHROME_BIN: chromeBin } : {}),
        ...(options.env || {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out waiting for process (${options.timeout || 60000}ms): ${args.join(' ')}\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`));
    }, options.timeout || 60000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ pid: child.pid, code, signal, stdout, stderr });
    });
  });
}

// Find any live OS processes (Node hosts or Chromium children) tagged with our unique run env var.
// Catches even processes reparented to PID 1 after a SIGKILL!
function findTaggedProcesses(runTag) {
  const needle = `MILLWRIGHT_WITNESS_RUN_TAG=${runTag}`;
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return found;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name))
      continue;
    const pid = Number(name);
    if (pid === process.pid)
      continue;
    try {
      const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
      if (!environ.includes(needle))
        continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      if (state === 'Z')
        continue; // Ignore zombies awaiting kernel reap
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      found.push({ pid, state, cmdline });
    } catch {
      // Process exited while scanning
    }
  }
  return found;
}

async function waitForZeroTaggedProcesses(runTag, maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  let remaining = findTaggedProcesses(runTag);
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
    remaining = findTaggedProcesses(runTag);
  }
  return remaining;
}

function findLeakedV8Dirs(coordPid) {
  const prefix = `millwright-v8cc-${coordPid}-`;
  const dirs = [];
  const bases = new Set([os.tmpdir()]);
  if (fs.existsSync('/dev/shm'))
    bases.add('/dev/shm');
  for (const base of bases) {
    try {
      for (const name of fs.readdirSync(base)) {
        if (name.startsWith(prefix)) {
          dirs.push(path.join(base, name));
        }
      }
    } catch {}
  }
  return dirs;
}

// @provenance verification: examples
// @provenance rule: rule_mw_sharded_coordinator_ownership
async function verifyShardedCoordinatorOwnership() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-sharded-dogfood-'));
  const hostLog = path.join(tmpDir, 'dogfood-hosts.jsonl');
  const runTag = `dogfood-${crypto.randomBytes(8).toString('hex')}`;
  const port = 42000 + Math.floor(Math.random() * 1500);

  try {
    const res = await runProcess(
      [
        millwrightBin,
        '--no-config',
        '--worker-isolation=virtual',
        '--node-hosts=2',
        '--asset-cache',
        'test',
        '-c', dogfoodCfgPath,
        '--reporter=json',
        '--output', path.join(tmpDir, 'out'),
      ],
      {
        cwd: repoRoot,
        env: {
          DOGFOOD_TMP_DIR: tmpDir,
          DOGFOOD_PORT: String(port),
          DOGFOOD_HOST_LOG: hostLog,
          MILLWRIGHT_WITNESS_RUN_TAG: runTag,
        },
        timeout: 60000,
      },
    );

    if (res.code !== 0) {
      throw new Error(`Sharded dogfood exited ${res.code}\nSTDOUT:\n${res.stdout.slice(-2000)}\nSTDERR:\n${res.stderr.slice(-2000)}`);
    }

    const report = JSON.parse(res.stdout);
    const expected = report.stats?.expected ?? 0;
    const unexpected = report.stats?.unexpected ?? -1;
    if (expected !== 9 || unexpected !== 0) {
      throw new Error(`Expected 9/9 passed in sharded dogfood, got expected=${expected}, unexpected=${unexpected}`);
    }

    // Verify globalSetup, globalTeardown, and webServer executed STRICTLY ONCE in coordinator
    const setupLines = fs.readFileSync(path.join(tmpDir, 'global-setup.marker'), 'utf8').trim().split('\n').filter(Boolean);
    const teardownLines = fs.readFileSync(path.join(tmpDir, 'global-teardown.marker'), 'utf8').trim().split('\n').filter(Boolean);
    const webServerLines = fs.readFileSync(path.join(tmpDir, 'webserver.marker'), 'utf8').trim().split('\n').filter(Boolean);
    if (setupLines.length !== 1) {
      throw new Error(`globalSetup expected strictly 1 execution, got ${setupLines.length}: ${JSON.stringify(setupLines)}`);
    }
    if (teardownLines.length !== 1) {
      throw new Error(`globalTeardown expected strictly 1 execution, got ${teardownLines.length}: ${JSON.stringify(teardownLines)}`);
    }
    if (webServerLines.length !== 1) {
      throw new Error(`webServer expected strictly 1 execution, got ${webServerLines.length}: ${JSON.stringify(webServerLines)}`);
    }
    if (!setupLines[0].endsWith(`:${res.pid}`) || !teardownLines[0].endsWith(`:${res.pid}`)) {
      throw new Error(`globalSetup/globalTeardown must execute in coordinator pid=${res.pid}, got setup=${setupLines[0]} teardown=${teardownLines[0]}`);
    }
    if (!fs.existsSync(path.join(tmpDir, 'auth.json'))) {
      throw new Error('storageState auth.json missing after sharded dogfood');
    }

    // Verify producedEnv reached all 8 chromium tests across BOTH child hosts
    const records = fs.readFileSync(hostLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (records.length !== 8) {
      throw new Error(`Expected 8 chromium host records, got ${records.length}`);
    }
    const distinctPids = new Set(records.map(r => r.pid));
    const distinctHostIds = new Set(records.map(r => r.hostId));
    if (distinctPids.size !== 2) {
      throw new Error(`Expected 2 distinct child host PIDs in dogfood, got ${JSON.stringify([...distinctPids])}`);
    }
    if (distinctPids.has(res.pid)) {
      throw new Error(`Child host PID must not equal coordinator PID ${res.pid}`);
    }
    if (!distinctHostIds.has('0') || !distinctHostIds.has('1')) {
      throw new Error(`Expected both hostId 0 and 1 in dogfood, got ${JSON.stringify([...distinctHostIds])}`);
    }
    for (const r of records) {
      if (r.globalTag !== 'global-setup-ok' || r.setupEnv !== 'from-setup-project') {
        throw new Error(`producedEnv/globalSetup env missing on host ${r.hostId}: ${JSON.stringify(r)}`);
      }
    }

    const orphans = await waitForZeroTaggedProcesses(runTag);
    if (orphans.length > 0) {
      throw new Error(`Orphan processes remained after sharded dogfood: ${JSON.stringify(orphans)}`);
    }

    console.log(
      `  [PASS] rule_mw_sharded_coordinator_ownership: dogfood 9/9 passed across 2 hosts (pids=${[...distinctPids].join(',')}, coord=${res.pid}), globalSetup/Teardown/webServer=1x, producedEnv=100%`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// @provenance verification: examples
// @provenance rule: rule_mw_sharded_syn_origin_isolation
async function verifyShardedSynOriginIsolation() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-sharded-pack-'));
  const hostLog = path.join(tmpDir, 'sharded-pack.jsonl');
  const runTag = `pack-${crypto.randomBytes(8).toString('hex')}`;

  let assetFetches = 0;
  const seenHosts = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (u.pathname === '/shared.js') {
      assetFetches++;
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end('window.__sharedAssetLoaded = true;');
      return;
    }
    if (u.pathname === '/redirect') {
      const id = u.searchParams.get('id') || 'x';
      const reqHost = req.headers.host;
      res.writeHead(302, {
        'Location': `http://${reqHost}/app?id=${id}`,
        'Set-Cookie': `srv_cookie=val_${id}; Domain=.localhost; Path=/`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    if (u.pathname === '/api/echo') {
      seenHosts.push(req.headers.host || '');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        host: req.headers.host || '',
        origin: req.headers.origin || '',
        cookie: req.headers.cookie || '',
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html><body><div id="ok">ready</div><script src="/shared.js"></script></body></html>');
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await runProcess(
      [
        millwrightBin,
        '--no-config',
        '--worker-isolation=virtual',
        '--node-hosts=2',
        '--pack-renderers',
        '--pack-origin-mode=passthrough',
        '--pack-host-invariant-assets',
        '--renderer-limit=4',
        '--asset-cache',
        '--lazy-paint',
        'test',
        '-c', cfgPath,
        'sharded-hosts.spec.js',
        '--workers=8',
        '--output', path.join(tmpDir, 'out'),
      ],
      {
        cwd: __dirname,
        env: {
          SHARDED_TEST_SERVER_URL: baseUrl,
          SHARDED_HOST_LOG: hostLog,
          MILLWRIGHT_WITNESS_RUN_TAG: runTag,
        },
        timeout: 60000,
      },
    );

    if (res.code !== 0) {
      throw new Error(`Sharded packed-renderers run exited ${res.code}\nSTDOUT:\n${res.stdout.slice(-2000)}\nSTDERR:\n${res.stderr.slice(-2000)}`);
    }

    const records = fs.readFileSync(hostLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (records.length !== 16) {
      throw new Error(`Expected 16 test records, got ${records.length}`);
    }

    const distinctPids = new Set(records.map(r => r.pid));
    const distinctHostIds = new Set(records.map(r => r.hostId));
    const distinctSynHosts = new Set(records.map(r => r.synHost));
    const synHostRe = new RegExp(`^h[01]g\\d+-t\\d+-o\\d+\\.localhost:${port}$`);

    if (distinctPids.size !== 2) {
      throw new Error(`Expected 2 distinct OS child host PIDs, got ${JSON.stringify([...distinctPids])}`);
    }
    if (distinctPids.has(res.pid)) {
      throw new Error(`Child host PID must differ from coordinator PID ${res.pid}`);
    }
    if (!distinctHostIds.has('0') || !distinctHostIds.has('1')) {
      throw new Error(`Expected both hostId 0 and 1, got ${JSON.stringify([...distinctHostIds])}`);
    }
    for (const r of records) {
      if (!synHostRe.test(r.synHost)) {
        throw new Error(`Synthetic Host "${r.synHost}" failed regex ${synHostRe}`);
      }
    }
    if (distinctSynHosts.size !== 16) {
      throw new Error(`Expected 16 unique synthetic Host headers across 16 tests, got ${distinctSynHosts.size}`);
    }
    for (const h of seenHosts) {
      if (!synHostRe.test(h)) {
        throw new Error(`Server observed non-conforming Host header "${h}"`);
      }
    }
    if (assetFetches < 1 || assetFetches > 4) {
      throw new Error(`Expected shared coordinator --asset-cache to deduplicate /shared.js across both hosts (1..4 fetches for 16 tests), got ${assetFetches}`);
    }

    const orphans = await waitForZeroTaggedProcesses(runTag);
    if (orphans.length > 0) {
      throw new Error(`Orphan processes remained after sharded packed-renderers run: ${JSON.stringify(orphans)}`);
    }

    console.log(
      `  [PASS] rule_mw_sharded_syn_origin_isolation: 16/16 isolated across 2 hosts (pids=${[...distinctPids].join(',')}, coord=${res.pid}), 16 unique h[01]g* hosts, /shared.js fetches=${assetFetches}/16`,
    );
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// @provenance verification: examples
// @provenance rule: rule_mw_sharded_crash_containment
async function verifyShardedCrashContainment() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-sharded-crash-'));
  const runTag = `crash-${crypto.randomBytes(8).toString('hex')}`;

  // Serve a real HTTP page + JS bundle so --v8-code-cache initializes Default/Code Cache/js/
  const srv = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end('window.__crashBundleOk = true;');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html><body><h1 id="title">crash-test-ok</h1><script src="/bundle.js"></script></body></html>');
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const crashUrl = `http://127.0.0.1:${srv.address().port}/`;

  try {
    const res = await runProcess(
      [
        millwrightBin,
        '--no-config',
        '--worker-isolation=virtual',
        '--node-hosts=2',
        '--v8-code-cache',
        'test',
        '-c', cfgPath,
        'sharded-crash.spec.js',
        '--retries=1',
        '--workers=2',
        '--reporter=json',
        '--output', path.join(tmpDir, 'out'),
      ],
      {
        cwd: __dirname,
        env: {
          SHARDED_CRASH_DIR: tmpDir,
          SHARDED_CRASH_URL: crashUrl,
          MILLWRIGHT_WITNESS_RUN_TAG: runTag,
        },
        timeout: 60000,
      },
    );

    if (res.code !== 0) {
      throw new Error(`Sharded crash-containment run exited ${res.code}\nSTDOUT:\n${res.stdout.slice(-2000)}\nSTDERR:\n${res.stderr.slice(-2000)}`);
    }

    const report = JSON.parse(res.stdout);
    const specs = report.suites?.[0]?.specs || [];
    const crashSpec = specs.find(s => s.title.startsWith('crasher-worker'));
    const siblingSpec = specs.find(s => s.title.startsWith('sibling-survivor'));
    const crashResults = crashSpec?.tests?.[0]?.results || [];
    const siblingResults = siblingSpec?.tests?.[0]?.results || [];

    if (siblingResults.length !== 1 || siblingResults[0].retry !== 0 || siblingResults[0].status !== 'passed') {
      throw new Error(`sibling-survivor must pass on attempt 0 without interruption, got ${JSON.stringify(siblingResults.map(r => ({ retry: r.retry, status: r.status })))}`);
    }
    if (crashResults.length !== 2 || crashResults[0].status === 'passed' || crashResults[1].retry !== 1 || crashResults[1].status !== 'passed') {
      throw new Error(`crasher-worker must fail on retry=0 and pass on retry=1 (no silent replay), got ${JSON.stringify(crashResults.map(r => ({ retry: r.retry, status: r.status })))}`);
    }

    const attempt0 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'attempt0.json'), 'utf8'));
    const attempt1 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'attempt1.json'), 'utf8'));
    const siblingReady = JSON.parse(fs.readFileSync(path.join(tmpDir, 'sibling-ready.json'), 'utf8'));
    const siblingDone = JSON.parse(fs.readFileSync(path.join(tmpDir, 'sibling-done.json'), 'utf8'));

    if (attempt0.hostId === siblingReady.hostId || attempt0.pid === siblingReady.pid) {
      throw new Error(`crasher and sibling must execute on distinct hosts: attempt0=${JSON.stringify(attempt0)} sibling=${JSON.stringify(siblingReady)}`);
    }
    if (attempt1.pid === attempt0.pid || attempt1.pid === siblingReady.pid || attempt1.pid === res.pid) {
      throw new Error(`respawned host must have fresh OS PID: attempt0=${attempt0.pid} attempt1=${attempt1.pid} sibling=${siblingReady.pid} coord=${res.pid}`);
    }
    if (attempt1.hostGen < 2 || attempt1.hostId !== attempt0.hostId) {
      throw new Error(`respawned host must increment MILLWRIGHT_WORKER_HOST_GEN >= 2 on same hostId: attempt0=${JSON.stringify(attempt0)} attempt1=${JSON.stringify(attempt1)}`);
    }
    if (siblingDone.pid !== siblingReady.pid || siblingDone.retry !== 0) {
      throw new Error(`sibling host must remain same PID across crash: ready=${JSON.stringify(siblingReady)} done=${JSON.stringify(siblingDone)}`);
    }

    // Verify zero orphan Node/Chromium child processes remain
    const orphans = await waitForZeroTaggedProcesses(runTag, 3000);
    if (orphans.length > 0) {
      throw new Error(`Orphan Node/Chromium processes remained after SIGKILL crash run: ${JSON.stringify(orphans)}`);
    }

    // Verify zero leaked /dev/shm/millwright-v8cc-<coordPid>-* directories remain
    const leakedDirs = findLeakedV8Dirs(res.pid);
    for (const d of [attempt0.userDataDir, attempt1.userDataDir, siblingReady.userDataDir]) {
      if (d && fs.existsSync(d) && !leakedDirs.includes(d)) {
        leakedDirs.push(d);
      }
    }
    if (leakedDirs.length > 0) {
      throw new Error(`Leaked V8 code-cache directories remained after SIGKILL crash run: ${JSON.stringify(leakedDirs)}`);
    }

    console.log(
      `  [PASS] rule_mw_sharded_crash_containment: host ${attempt0.hostId} SIGKILLed (pid=${attempt0.pid} -> respawn pid=${attempt1.pid} gen=${attempt1.hostGen}, retry=1), sibling host ${siblingReady.hostId} (pid=${siblingReady.pid}) passed retry=0, 0 leaked v8cc dirs, 0 orphan procs`,
    );
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await verifyShardedCoordinatorOwnership();
  await verifyShardedSynOriginIsolation();
  await verifyShardedCrashContainment();
}

main().catch((err) => {
  console.error('  sharded-hosts witness FAILED:', err?.stack || err);
  process.exitCode = 1;
});
