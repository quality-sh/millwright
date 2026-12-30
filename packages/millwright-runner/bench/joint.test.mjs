import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'joint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'cases.spec.ts');
  writeFileSync(file, `
    test('ui', async ({page}) => page.goto('/'));
    test('api', async ({request}) => request.get('/'));
  `);
  const groups = ['api', 'ui', 'ui', 'api', 'api'].map((title, i) => ({
    key: String(i), file, tests: [{ title, timeout: 10000, retries: 0 }],
  }));
  const pressure = (us, bytes) => {
    writeFileSync(join(dir, 'cpu.pressure'), 'some avg10=0.00 total=' + us + '\nfull avg10=0.00 total=0\n');
    writeFileSync(join(dir, 'memory.current'), String(bytes));
  };
  pressure(0, 0);
  writeFileSync(join(dir, 'memory.max'), '1000');
  writeFileSync(join(dir, 'cpu.max'), '100000 100000');
  execFileSync('rustc', ['--target=wasm32-unknown-unknown', '--edition=2021', '--crate-type=cdylib',
    '-O', 'bench/joint.rs', '-o', join(dir, 'joint.wasm')]);
  const env = { MW_SUITE: 'joint', ARM: 'J', BENCH_CGROUP: dir, MW_RESULT: join(dir, 'run'), MW_BIN: dir };
  return { env, groups, pressure, dir };
}

// @provenance verifies: rule_mw_sched_safety_invariants
test('built runner reserves complementary groups synchronously, drains, and never duplicates leases', async t => {
  const { env, groups } = fixture(t);
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
    Object.assign(process.env, previous);
  });
  const { schedule } = await import('../../millwright/dist/runner/scheduler.js');
  const started = [];
  let active = 0, peak = 0;
  await schedule({ groups, workers: 5 }, async group => {
    started.push(group.key);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return 0;
  });
  assert.equal(peak, 2);
  assert.deepEqual(started, ['1', '0', '2', '3', '4']);
  const report = JSON.parse(readFileSync(env.MW_RESULT + '.joint', 'utf8'));
  assert.equal(report.done, 5);
  assert.equal(report.browser, 2);
  process.env.MILLWRIGHT_COORDINATOR_URL = 'https://invalid.invalid';
  t.after(() => delete process.env.MILLWRIGHT_COORDINATOR_URL);
  await assert.rejects(schedule({ groups, workers: 5 }, async () => 0), /local/);
});

test('controller gates growth on completions and PSI and drains on age and memory', async t => {
  const { env, groups, pressure } = fixture(t);
  const { createPolicy } = await import('./joint.mjs');
  const policy = await createPolicy({ groups, workers: 5 }, env, () => 0);
  const ready = new Map(groups.map(g => [g.key, g]));
  const running = policy.reserve(ready, 0);
  policy.sample(1000);
  assert.equal(policy.target, 2);
  policy.complete(running);
  const next = policy.reserve(ready, 1000);
  pressure(600000, 10);
  policy.sample(2000);
  assert.equal(policy.target, 2);
  policy.sample(3000);
  assert.equal(policy.target, 3);
  policy.sample(5000);
  assert.equal(policy.target, 1);
  policy.complete(next);
  policy.reserve(ready, 6000);
  policy.sample(7000);
  assert.equal(policy.target, 2);
  pressure(700000, 780);
  policy.sample(8000);
  assert.equal(policy.target, 1);
});
