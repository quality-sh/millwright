import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditSuiteCompatibility, buildRecommendations } from '../packages/millwright/src/workloadProfiler.js';
import { resolveMillwrightOptions } from '../packages/millwright/src/configLoader.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-tune-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('HTTPS alone does not block packing', t => {
  const cwd = temp(t);
  fs.writeFileSync(path.join(cwd, 'playwright.config.js'), `module.exports={use:{baseURL:'https://localhost'}}`);
  fs.writeFileSync(path.join(cwd, 'app.spec.js'), '');
  const audit = auditSuiteCompatibility(cwd);
  assert.equal(audit.effectivePackablePct, 100);
  const result = buildRecommendations(audit, {ioWaitPct: 80, testWallToCpuRatio: 5,
    testsPerMin: 100, sampleWorkers: 2, estimatedMiBPerWorker: 64});
  assert.equal(result.recommendedProfile, 'io-dense');
  assert.equal(result.runnerSizing.runner2vcpu8gib.projectedTestsPerMin, null);
});

// @provenance verifies: rule_mw_autotune
test('paired sweep rejects incomplete, failed, over-budget and slow probes', async t => {
  const { runAutotune } = await import('../packages/millwright/src/autotuner.js');
  const cwd = temp(t);
  const tests = ['a','b','c','d','e'].map(title => `[] › x.spec.js › ${title}`);
  const sample = { testList: [tests[0], tests[2], tests[4]], testsPassed: 3, testsFailed: 0,
    runErrors: [], exitCode: 0, wallSec: 2, peakPssMiB: 500, durationsMs: [1,2,100], reportParsed: true };
  const options = {cwd, sampleTests: 3, sampleWorkers: 2, cpus: 2, memoryMiB: 600,
    writeConfigPath: 'millwright.config.json', playwrightArgs: []};
  await assert.rejects(runAutotune({...options, playwrightArgs:['--no-pack-renderers']},
    async () => sample), /Millwright flags/);
  for (const [change, reason] of [
    [{ testsFailed: 1, testsPassed: 2, failedTests: [{error:'newCDPSession'}] }, /1\/3.*newCDPSession/],
    [{ exitCode: 137 }, /137/], [{ oomKills: 1 }, /OOM/],
    [{ peakPssMiB: 601 }, /memory/], [{ peakPssMiB: 0 }, /memory/],
    [{ durationsMs: [1,2,201] }, /p95/], [{ testsPassed: 2 }, /passed/],
    [{ testList: tests.slice(0,3) }, /slice/],
  ]) {
    const report = await runAutotune(options, async (flags, args) => args.includes('--list')
      ? {...sample, testList: tests} : flags.includes('--pack-renderers')
        ? {...sample, wallSec: 0.5, ...change} : {...sample, wallSec: flags.includes('--v8-code-cache') ? 1 : 2});
    assert.equal(report.winner, 'v8-code-cache');
    assert.match(report.candidates[2].disqualified, reason);
  }
  const report = await runAutotune({...options, cpus: 4}, async (flags,args) => args.includes('--list')
    ? {...sample, testList: tests} : {...sample, wallSec: flags.includes('--pack-renderers') ? 1 : 2});
  assert.equal(report.candidates.length, 4);
  assert.equal(report.winner, 'packed-v8cc');
  const file = await resolveMillwrightOptions([], {}, cwd);
  const cli = await resolveMillwrightOptions(report.flags, {}, cwd);
  assert.equal(file.packV8cc, true);
  assert.deepEqual({...file, configPath:null}, cli);
  const none = await runAutotune(options, async () => ({...sample, testsPassed:0}));
  assert.equal(none.winner, null);
  assert.deepEqual(await resolveMillwrightOptions([], {}, cwd), file);
});
