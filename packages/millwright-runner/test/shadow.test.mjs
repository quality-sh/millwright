import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Progress, cgroup, delta, flow } from '../src/shadow.ts';

function temp(t) {
  const path = mkdtempSync(resolve('shadow-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// @provenance verification: examples
// @provenance rule: rule_mw_shadow_pressure
test('marginal pass rate uses occupied slots and needs two measured windows', () => {
  const progress = new Progress();
  progress.sample(0, 1, 0);
  assert.equal(progress.sample(5000, 3, 1).marginal, null);
  progress.sample(7500, 1, 3);
  const next = progress.sample(10000, 0, 4);
  assert.equal(next.mean_active, 2);
  assert.equal(next.passes_s, 0.6);
  assert.ok(Math.abs(next.marginal - 0.4) < 1e-6);
  assert.equal(progress.sample(15000, 0, 4).marginal, null);
});

test('upstream rates exclude cancellations and are missing across a proxy restart or outage', () => {
  const first = { started: 12, completed: 8, cancelled: 1 };
  const second = { started: 17, completed: 10, cancelled: 2 };
  assert.deepEqual(flow(first, second, 500), { started_s: 10, completed_s: 4, cancelled_s: 2 });
  assert.equal(flow(second, first, 500), null);
  assert.equal(flow(null, second, 250), null);
  assert.equal(flow(second, null, 250), null);
});

test('PSI totals become stall fractions, unavailable and reset counters stay missing', async (t) => {
  const path = temp(t);
  writeFileSync(join(path, 'cpu.max'), '150000 100000\n');
  writeFileSync(join(path, 'cpu.stat'), 'nr_periods 42\nnr_throttled 3\nthrottled_usec 11\n');
  writeFileSync(join(path, 'memory.events'), 'high 7\noom_kill 2\n');
  writeFileSync(join(path, 'cpu.pressure'), 'some avg10=1.40 avg60=0.50 avg300=0.10 total=100000\n');
  const counters = await cgroup(path);
  assert.equal(counters.quota_cores, 1.5);
  assert.equal(counters.oom_kill, 2);
  assert.equal(counters.io_some_us, undefined);
  const diff = delta({ cpu_some_us: 50000, nr_throttled: 5, high: 2 }, counters, 250);
  assert.equal(diff.cpu_some, 0.2);
  assert.equal(diff.high, 5);
  assert.equal(diff.nr_throttled, undefined);
  assert.equal(diff.io_some, undefined);
});

// @provenance verification: examples
// @provenance rule: rule_mw_shadow_pressure
test('the real runner emits anonymous phases before completion and isolates observer failures', (t) => {
  const dir = temp(t);
  const file = join(dir, 'case.spec.ts');
  writeFileSync(
    file,
    `import {test} from '@playwright/test';
    test('private-title', async()=>{await new Promise(resolve=>setTimeout(resolve, 550))})`,
  );
  const result = join(dir, 'report');
  function run(mode, out) {
    const child = spawnSync(process.execPath, ['src/runner.ts', '--reporter=json', file], {
      env: {
        ...process.env,
        MW_SHADOW: mode,
        MW_RESULT: out,
        BENCH_CGROUP: dir,
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(child.status, 0, child.stderr + child.stdout);
  }
  run('0', result);
  assert.ok(!existsSync(result + '.shadow'));
  run('1', join(dir, 'missing', 'report'));
  run('1', result);
  assert.ok(existsSync(result + '.shadow'), 'missing pressure trace');
  const text = readFileSync(result + '.shadow', 'utf8');
  assert.ok(!text.includes('private-title'));
  const rows = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(rows.some((r) => r.phases?.body === 1 && !r.passed));
  const end = rows.find((r) => r.status === 'passed');
  assert.ok(end.durations_ms.body >= 500);
  assert.ok(end.durations_ms.setup >= 0 && end.durations_ms.teardown >= 0);
  assert.equal(rows.at(-1).passed, 1);
});
