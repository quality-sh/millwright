import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const millwrightBin = path.join(repoRoot, 'packages/millwright/bin/millwright.mjs');
const cfgPath = path.join(__dirname, 'playwright-millwright.config.mjs');

function spawnRunner(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: __dirname,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

// @provenance verification: conformance
// @provenance rule: rule_mw_ws_blob_prune
// @provenance rule: rule_mw_ws_bearer_auth
// @provenance rule: rule_mw_ws_lpt_claim
async function runWorkStealWitness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-ws-witness-'));
  const historyFile = path.join(tmpDir, 'history.json');
  const authToken = crypto.randomBytes(16).toString('hex');

  // 1. Launch Rust work-stealing coordinator (`millwright coord`)
  const coord = spawn(
    process.execPath,
    [millwrightBin, 'coord', '--bind', '127.0.0.1:0', '--lease-ttl-ms', '15000', '--auth-token', authToken, '--history-file', historyFile],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let coordUrl = '';
  try {
    coordUrl = await new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: coord.stdout });
      const timer = setTimeout(() => reject(new Error('Coordinator startup timed out')), 10000);
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.listening) {
            clearTimeout(timer);
            rl.close();
            resolve(msg.listening);
          }
        } catch {}
      });
      coord.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Coordinator exited early with code ${code}`));
      });
    });

    // 2. Verify Tier-1 Security: unauthenticated request MUST return 401
    const unauth = await fetch(`${coordUrl}/v1/runs/auth-check/status`);
    if (unauth.status !== 401) {
      throw new Error(`Expected 401 for unauthenticated coordinator request, got ${unauth.status}`);
    }

    // 3. Baseline: Static 3-shard Playwright run (Shard 1 gets the clustered slow tests)
    const staticLog = path.join(tmpDir, 'static.jsonl');
    const tStatic0 = Date.now();
    const staticResults = await Promise.all([1, 2, 3].map((shardIdx) =>
      spawnRunner(
        [
          millwrightBin, '--worker-isolation=virtual', '--browser-roots=0',
          'test', '-c', cfgPath, 'work-steal-skewed.spec.js',
          '--workers=1', `--shard=${shardIdx}/3`,
          '--output', path.join(tmpDir, `static-out-${shardIdx}`),
        ],
        { WS_EXEC_LOG: staticLog, MILLWRIGHT_RUNNER_ID: `static-${shardIdx}` },
      ),
    ));
    const staticMs = Date.now() - tStatic0;
    for (const r of staticResults) {
      if (r.code !== 0)
        throw new Error(`Static shard failed (exit ${r.code}): ${r.stdout}\n${r.stderr}`);
    }

    // 4. Dynamic 3-runner work-stealing Run #1 (cold — populates LPT duration history)
    const run1Log = path.join(tmpDir, 'ws-run1.jsonl');
    const run1Results = await Promise.all(['r1', 'r2', 'r3'].map((rid) =>
      spawnRunner(
        [
          millwrightBin, '--worker-isolation=virtual', '--browser-roots=0',
          '--coordinator-url', coordUrl, '--run-id', 'witness-run-1', '--runner-id', rid, '--auth-token', authToken,
          'test', '-c', cfgPath, 'work-steal-skewed.spec.js',
          '--workers=1',
          '--output', path.join(tmpDir, `ws1-out-${rid}`),
        ],
        { WS_EXEC_LOG: run1Log },
      ),
    ));
    for (const r of run1Results) {
      if (r.code !== 0)
        throw new Error(`Work-steal run 1 failed (exit ${r.code}): ${r.stdout}\n${r.stderr}`);
    }

    const run1Events = fs.readFileSync(run1Log, 'utf8').trim().split('\n').map(JSON.parse);
    const run1Names = new Set(run1Events.map(e => e.name));
    if (run1Events.length !== 9 || run1Names.size !== 9) {
      throw new Error(`Run 1 expected 9 unique test executions, got ${run1Events.length} (${run1Names.size} unique)`);
    }

    // Verify history file was persisted for LPT ordering
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    if (Object.keys(history).length !== 9) {
      throw new Error(`Expected 9 entries in LPT history file, got ${Object.keys(history).length}`);
    }

    // 5. Dynamic 3-runner work-stealing Run #2 (warm LPT history + --reporter=blob + playwright merge-reports!)
    const run2Log = path.join(tmpDir, 'ws-run2.jsonl');
    const blobDir = path.join(tmpDir, 'blobs');
    fs.mkdirSync(blobDir, { recursive: true });
    const tWs20 = Date.now();
    const run2Results = await Promise.all(['r1', 'r2', 'r3'].map((rid) =>
      spawnRunner(
        [
          millwrightBin, '--worker-isolation=virtual', '--browser-roots=0',
          '--coordinator-url', coordUrl, '--run-id', 'witness-run-2', '--runner-id', rid, '--auth-token', authToken,
          'test', '-c', cfgPath, 'work-steal-skewed.spec.js',
          '--workers=1',
          '--reporter=blob',
          '--output', path.join(tmpDir, `ws2-out-${rid}`),
        ],
        {
          WS_EXEC_LOG: run2Log,
          PLAYWRIGHT_BLOB_OUTPUT_FILE: path.join(blobDir, `report-${rid}.zip`),
        },
      ),
    ));
    const ws2Ms = Date.now() - tWs20;
    for (const r of run2Results) {
      if (r.code !== 0)
        throw new Error(`Work-steal run 2 failed (exit ${r.code}): ${r.stdout}\n${r.stderr}`);
    }

    const run2Events = fs.readFileSync(run2Log, 'utf8').trim().split('\n').map(JSON.parse);
    const run2Names = new Set(run2Events.map(e => e.name));
    if (run2Events.length !== 9 || run2Names.size !== 9) {
      throw new Error(`Run 2 expected 9 unique test executions, got ${run2Events.length} (${run2Names.size} unique)`);
    }

    // 6. Merge all 3 blob reports with stock `playwright merge-reports --reporter=json`
    const mergeProc = spawnSync(
      process.execPath,
      [playwrightCli, 'merge-reports', '--reporter=json', blobDir],
      { cwd: repoRoot, encoding: 'utf8', timeout: 20000 },
    );
    if (mergeProc.status !== 0) {
      throw new Error(`playwright merge-reports failed (exit ${mergeProc.status}): ${mergeProc.stderr}\n${mergeProc.stdout}`);
    }
    const merged = JSON.parse(mergeProc.stdout);
    const expectedPassed = merged.stats?.expected ?? 0;
    const unexpectedFailed = merged.stats?.unexpected ?? -1;
    const skippedCount = merged.stats?.skipped ?? -1;
    if (expectedPassed !== 9 || unexpectedFailed !== 0 || skippedCount !== 0) {
      throw new Error(`Merged blob report mismatch: expected=9/0/0 got expected=${expectedPassed}, unexpected=${unexpectedFailed}, skipped=${skippedCount}`);
    }

    const statusResp = await fetch(`${coordUrl}/v1/runs/witness-run-2/status`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    const status = await statusResp.json();
    if (status.total !== 9 || status.completed !== 9 || status.pending !== 0 || status.leased !== 0) {
      throw new Error(`Unexpected coordinator final status: ${JSON.stringify(status)}`);
    }
    const activeRunners = Object.keys(status.runners).length;
    if (activeRunners < 2) {
      throw new Error(`Expected work distributed across >=2 runners, got ${JSON.stringify(status.runners)}`);
    }

    const distribution = Object.entries(status.runners)
      .map(([rid, st]) => `${rid}=${st.completed}`)
      .join(', ');
    console.log(
      `  work-steal 3-runner witness: 9/9 exactly-once (${distribution}), merged-blob=${expectedPassed}/9 passed, static-3shard=${staticMs}ms vs dynamic-LPT=${ws2Ms}ms -> PASS`,
    );
  } finally {
    coord.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { coord.kill('SIGKILL'); } catch {}
        resolve();
      }, 2000);
      coord.once('exit', () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runWorkStealWitness().catch((err) => {
  console.error('  work-steal witness FAILED:', err?.stack || err);
  process.exitCode = 1;
});
