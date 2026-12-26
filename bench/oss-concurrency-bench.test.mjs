import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('diagnostics reject a missing CPU budget before running the suite', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-url', 'http://127.0.0.1',
  ], { env: { ...process.env, BENCH_PROBE: 'true', BENCH_DIAGNOSE: 'true', BENCH_CGROUP: '' } }),
  /Diagnostic comparisons require/);
});

test('counts overlap by elapsed time including gaps, but not touching endpoints', async () => {
  const { measureOverlap } = await import('./overlap.mjs');
  // Two slots busy for 3 ms, one for 6 ms, neither for 1 ms.
  const intervals = [[5, 8], [0, 5], [2, 5], [9, 10]];
  assert.deepEqual(measureOverlap(intervals), {
    peakActive: 2, meanActive: 1.2, medianActive: 1, peakMs: 3, spanMs: 10,
  });
});

test('CPU comparisons preserve boxed and API step locations and CDP payloads', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-cpu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'reporting.spec.ts'), `
    const { test, expect } = require('@playwright/test');
    test('location', async ({ page }) => {
      await test.step('boxed', async () => {
        const payload = '🏭\\0'.repeat(30000);
        expect(await page.evaluate(s => s, payload)).toBe(payload);
      }, { box: true });
      await page.setContent('<button>Ready</button>');
      await page.locator('button').click();
    });
  `);
  const origin = http.createServer((_, res) => res.end('{"assetRequests":0}'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir,
    '--target-url', `http://127.0.0.1:${origin.address().port}`,
    '--workers', '1', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, BENCH_CPU_SWEEP: 'true', BENCH_PROBE: 'true',
    BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => r.arm), [
    'stock', 'millwright', 'step-stacks', 'pipe', 'both', 'v8-cache', 'v8-both', 'repeat-control',
  ]);
  const locations = row => row.diagnostics.coordinator.tests[0].steps
    .filter(s => s.category !== 'hook').map(s => [s.title, s.location?.line, s.location?.column, s.location?.file]);
  assert.deepEqual(locations(rows[0]).map(([, line]) => line), [4, 8, 9]);
  for (const row of rows) {
    assert.ok(row.strictPass);
    assert.deepEqual(locations(row), locations(rows[0]), row.arm);
  }
});

test('ALL includes upstream exclusions and captures each repeat from both runners', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'react-wiring.spec.ts'), `
    const { test } = require('@playwright/test');
    test('one', async ({ page }) => {
      await page.setContent('<button>Click</button>');
      await page.locator('button').click();
    });
    test('two', async () => {});
  `);
  const probe = http.createServer((_, res) => res.end('{"assetRequests":0}'));
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  t.after(() => probe.close());
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir,
    '--target-url', `http://127.0.0.1:${probe.address().port}`,
    '--workers', '2', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, REPEAT_EACH: '2', COMPARE_PAINT: 'true', BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true', BENCH_CPU_TRACE: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => [r.arm, r.strictPass, r.uniquePassed]), [
    ['stock', true, 4], ['native-paint', true, 4], ['millwright', true, 4],
  ]);
  for (const row of rows) {
    assert.ok(row.peakActive >= 1 && row.peakActive <= 2);
    assert.ok(row.meanActive > 0 && row.meanActive <= row.peakActive);
    assert.ok(row.diagnostics.nodeCpuSec > 0);
    assert.equal(row.peakPssMiB, null);
    assert.equal(row.mibPerWorker, null);
    assert.equal(row.testsPerMinPerGiB, null);
    const traces = path.join(dir, 'reports', `cpu-${row.arm}-w2`);
    assert.ok(fs.existsSync(traces), `missing CPU traces for ${row.arm}`);
    const files = fs.readdirSync(traces);
    assert.ok(files.some(name => name.endsWith('.cpuprofile')));
    const events = files.filter(name => name.endsWith('.json')).flatMap(name =>
      JSON.parse(fs.readFileSync(path.join(traces, name))).traceEvents);
    assert.ok(events.some(e => e.name === 'Layout' && e.tdur > 0));
    assert.ok(row.diagnostics.originMs.some(ms => ms > 0));
    assert.ok(row.diagnostics.coordinator.loopP95Ms > 0);
    assert.equal(row.diagnostics.coordinator.tests.length, 4);
    assert.ok(row.diagnostics.coordinator.tests.every(t => t.steps.some(s => s.title === 'Before Hooks')));
    const log = fs.readFileSync(path.join(dir, `reports/run-${row.arm}-w2.log`), 'utf8');
    assert.equal(log.includes('--lazy-paint'), row.arm === 'millwright');
  }
});
