import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

test('codec profile accumulates user and system CPU for each phase', async () => {
  const { stderr } = await promisify(execFile)(process.execPath, ['-e', `
    const profile = require('./crdtp-profile.cjs');
    process.threadCpuUsage = start => start ? { user: 3, system: 2 } : { user: 10, system: 4 };
    const feed = profile.createReader(decode => setImmediate(decode));
    for (const id of [1, 2]) feed(profile.encode({ id, result: {} }));
  `], { cwd: fileURLToPath(new URL('.', import.meta.url)) });
  const stats = JSON.parse(stderr.match(/\[codec\] (.+)/)[1]);
  for (const phase of [stats.encode, stats.framing, stats.decode]) {
    assert.equal(phase.calls, 2);
    assert.equal(phase.cpuUs, 10);
  }
});

test('Miniflux lists one journey for each of 128 readers', async () => {
  const { stdout } = await promisify(execFile)(process.execPath,
    ['node_modules/@playwright/test/cli.js', 'test', '--list', '--reporter=list', 'categories.spec.mjs'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(new Set(stdout.match(/reader \d+ manages a category/g)).size, 128);
});

test('curated Grafana suite exposes 64 distinct parallel cases without a live host', async () => {
  const { stdout } = await promisify(execFile)(process.execPath,
    ['node_modules/@playwright/test/cli.js', 'test', '--list', '--reporter=list', 'grafana.spec.cjs'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)) });
  const cases = stdout.split('\n').filter(line => line.includes('› Grafana '));
  assert.equal(new Set(cases.map(line => line.split('› ').at(-1))).size, 64);
});

test('fast source maps preserve V8 async Promise.all and native frames', async () => {
  const script = `
    require('./packages/millwright/src/patchLoader.js');
    const sms = require('playwright-core/lib/utilsBundle').sourceMapSupport;
    if (typeof sms._fastMapPosition !== (process.env.MILLWRIGHT_MEGA_STACK === '0' ? 'undefined' : 'function'))
      throw Error('Unexpected source map fast path');
    sms.install();
    async function sample() {
      await Promise.resolve();
      [1].map(() => console.log(new Error('sample').stack));
    }
    Promise.all([sample()]);
  `;
  const run = async enabled => (await promisify(execFile)(process.execPath, ['-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, MILLWRIGHT_MEGA_STACK: enabled },
  })).stdout;
  const [stock, fast] = await Promise.all([run('0'), run(undefined)]);
  assert.match(stock, /async Promise\.all/);
  assert.equal(fast, stock);
});

for (const mode of ['cloudflared', 'local'])
test(`Lexical CPU tracing reaches the sweep probe checks over ${mode}`, async t => {
  const group = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-budget-'));
  t.after(() => fs.rmSync(group, { recursive: true, force: true }));
  fs.writeFileSync(path.join(group, 'memory.max'), '8589934592');
  await assert.rejects(promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'lexical', '--target-url', mode === 'local' ? 'http://127.0.0.1:4000' : 'https://example.org',
    '--no-profile', '--tunnel-mode', mode,
  ], { env: { ...process.env, BENCH_PROTOCOL_SWEEP: 'true', BENCH_CPU_TRACE: 'true',
    BENCH_CGROUP: group, BENCH_PROBE: 'false' } }), /CPU sweep requires timing probes/);
});

test('local ABBA isolates candidate CLI, Chromium arguments and environment', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-abba-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = http.createServer((_, res) => res.end('{"assetRequests":0}'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'candidate.spec.ts'), `
    const { test } = require('@playwright/test');
    test('paired', async ({ page }) => {
      const exposed = await page.evaluate(() => typeof gc === 'function');
      require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'seen'))},
        [process.env.CANDIDATE, process.env.REF_MARK, exposed].join(',') + '\\n');
    });
  `);
  const checkout = path.join(dir, 'candidate');
  fs.cpSync(new URL('../packages/millwright', import.meta.url), path.join(checkout, 'packages/millwright'), { recursive: true });
  fs.symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), path.join(checkout, 'node_modules'));
  const cli = path.join(checkout, 'packages/millwright/bin/millwright.mjs');
  fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace('const __dirname', `process.env.REF_MARK='yes';\nconst __dirname`));
  const candidate = { name: 'flags', variant: 'packed-https', ref: 'exp/test', flags: ['--js-flags=--expose-gc'], env: { CANDIDATE: 'yes' } };
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir, '--tunnel-mode', 'local',
    '--target-url', `http://127.0.0.1:${origin.address().port}`,
    '--workers', '1', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, BENCH_PROTOCOL_SWEEP: 'true', BENCH_CANDIDATE: JSON.stringify(candidate),
    BENCH_CANDIDATE_ROOT: checkout, BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => r.arm), ['control-1', 'treatment-1', 'treatment-2', 'control-2']);
  assert.ok(rows.every(r => r.strictPass && r.diagnostics.coordinator.assetCache === false));
  assert.deepEqual(rows.map(r => r.diagnostics.coordinator.pack?.packed ?? 0), [0, 1, 1, 0]);
  assert.equal(fs.readFileSync(path.join(dir, 'seen'), 'utf8'), ',,false\nyes,yes,true\nyes,yes,true\n,,false\n');
});

test('matrix summaries weight VMs equally and reject incomplete or failed pairs', async () => {
  const { summarize } = await import('./exp-matrix.mjs');
  const cell = values => ({ meta: { candidate: { name: 'fast' }, workersList: [6] },
    rows: ['control-1', 'treatment-1', 'treatment-2', 'control-2'].map((arm, i) =>
      ({ arm, strictPass: true, wallSec: values[i], sampledPeakCgroupMiB: [400, 300, 300, 400][i],
        diagnostics: { sampledCpuSec: {} } })) });
  const failed = cell([1, 2, 3, 4]);
  failed.rows[2].strictPass = false;
  const partial = cell([1, 2, 3, 4]);
  partial.rows.pop();
  const text = summarize([cell([8, 9, 7, 12]), cell([100, 90, 90, 100]), failed, partial]);
  assert.match(text, /fast \| 6 \| wallSec \| 2\/4 \| -15.00% \| -17.50% … -12.50% \| -20.00% … -10.00%/);
  assert.match(text, /fast \| 6 \| sampledPeakCgroupMiB \| 2\/4 \| -25.00%/);
});

test('diagnostics reject a missing CPU budget before running the suite', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-url', 'http://127.0.0.1',
  ], { env: { ...process.env, BENCH_PROBE: 'true', BENCH_DIAGNOSE: 'true', BENCH_CGROUP: '' } }),
  /Diagnostic comparisons require/);
});

test('native protocol sweeps reject an inherited two-core quota', async t => {
  const group = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-quota-'));
  t.after(() => fs.rmSync(group, { recursive: true, force: true }));
  fs.writeFileSync(path.join(group, 'memory.max'), '8589934592');
  fs.writeFileSync(path.join(group, 'cpu.max'), '200000 100000');
  await assert.rejects(promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'grafana', '--target-url', 'https://example.org',
  ], { env: { ...process.env, BENCH_CGROUP: group, TWO_CPU: 'false',
    BENCH_PROTOCOL_SWEEP: 'true', BENCH_PROTOCOL_CANDIDATES: 'v8cc-fast',
    BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true' } }), /Unexpected benchmark limits: .*"cpuMax":"200000 100000"/);
});

test('focused protocol comparisons reject control names, duplicates and unknown experiments', async () => {
  for (const selection of ['stock', 'locator,locator', 'typo']) {
    await assert.rejects(promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
      '--target-url', 'http://127.0.0.1',
    ], { env: { ...process.env, BENCH_PROTOCOL_SWEEP: 'true', BENCH_PROTOCOL_CANDIDATES: selection } }),
    /Invalid protocol candidates/);
  }
});

for (const target of ['xyflow', 'miniflux'])
test(`${target}: an unreachable host reports the underlying error before discovery`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-unreachable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = http.createServer(req => req.socket.destroy());
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  await assert.rejects(promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', target, '--app-dir', dir, '--out-dir', path.join(dir, 'reports'),
    '--target-url', `http://127.0.0.1:${origin.address().port}`,
  ]), { code: 1, stderr: /UND_ERR_SOCKET|ECONNRESET/ });
});

test('packed grid checks packing across both hosts and splits the global renderer limit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-grid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'grid.spec.ts'), `
    const { test } = require('@playwright/test');
    for (let i = 0; i < 2; i++) test('grid ' + i, async ({ page }) => { await page.title(); });
  `);
  const origin = http.createServer((_, res) => res.end('{"assetRequests":0}'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir, '--target-url', `http://127.0.0.1:${origin.address().port}`,
    '--workers', '2', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, BENCH_PROTOCOL_SWEEP: 'true', TWO_CPU: 'false',
    BENCH_PROTOCOL_CANDIDATES: 'packed-m1-k4,packed-m2-k8', BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => r.arm), ['packed-m1-k4', 'packed-m2-k8']);
  assert.ok(rows.every(r => r.strictPass && r.diagnostics.coordinator.pack.packed === 2));
  const hosts = rows[1].diagnostics.hosts;
  assert.deepEqual(hosts.map(h => h.limit), [4, 4]);
  assert.ok(hosts.every(h => h.loopBusy > 0 && h.loopP95Ms > 0 && h.pack.packed === 1));
});

test('stacked treatments start warm with only stock and shipping controls', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-stack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'stack.spec.ts'), `
    const { test } = require('@playwright/test');
    test('stack', async ({ page }) => { await page.title(); });
  `);
  const preload = path.join(dir, 'check.cjs');
  fs.writeFileSync(preload, `
    if (process.argv[1]?.endsWith('/millwright.mjs')) {
      const fs = require('node:fs');
      const warm = process.env.MILLWRIGHT_PATCH_CACHE === '1' &&
        fs.readdirSync(require('node:module').getCompileCacheDir()).some(f => f.endsWith('.mwpatch'));
      fs.appendFileSync(__dirname + '/seen', process.env.MILLWRIGHT_MEGA_STACK + ':' + warm + '\\n');
    }
  `);
  const origin = http.createServer((_, res) => res.end('{"assetRequests":0}'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir, '--target-url', `http://127.0.0.1:${origin.address().port}`,
    '--workers', '1', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, BENCH_PROTOCOL_SWEEP: 'true',
    BENCH_PROTOCOL_CANDIDATES: 'v8cc-20ms-pc,packed-v8cc-pc', BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => r.arm), ['stock', 'millwright', 'v8cc-20ms-pc', 'packed-v8cc-pc']);
  assert.ok(rows.every(r => r.strictPass));
  assert.equal(fs.readFileSync(path.join(dir, 'seen'), 'utf8'), '1:false\n1:true\n1:true\n');
});

test('direct comparison fetches the same static assets as stock across isolated contexts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let assetRequests = 0;
  const origin = http.createServer((req, res) => {
    if (req.url === '/__mw_stats') return res.end(JSON.stringify({ assetRequests }));
    if (req.url === '/app.js') {
      assetRequests++;
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=3600' });
      return res.end('document.title = "loaded"');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<script src="/app.js"></script>');
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => origin.close());
  const url = `http://127.0.0.1:${origin.address().port}`;
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'loads.spec.ts'), `
    const { test, expect } = require('@playwright/test');
    for (const name of ['first', 'second']) test(name, async ({ page }) => {
      await page.goto('${url}/');
      expect(await page.title()).toBe('loaded');
    });
  `);
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./oss-concurrency-bench.mjs', import.meta.url)),
    '--target-app', 'xyflow', '--app-dir', dir, '--target-url', url,
    '--workers', '1', '--no-profile', '--out-dir', 'reports', '--spec-filter', 'ALL',
  ], { cwd: dir, env: { ...process.env, BENCH_PROTOCOL_SWEEP: 'true', BENCH_PROTOCOL_CANDIDATES: 'direct',
    BENCH_PROBE: 'true', BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => [r.arm, r.strictPass, r.originAssetFetches, r.diagnostics.coordinator.assetCache]), [
    ['stock', true, 2, null], ['millwright', true, 1, true],
    ['direct', true, 2, false], ['repeat-control', true, 1, true],
  ]);
});

test('counts overlap by elapsed time including gaps, but not touching endpoints', async () => {
  const { measureOverlap } = await import('./overlap.mjs');
  // Two slots busy for 3 ms, one for 6 ms, neither for 1 ms.
  const intervals = [[5, 8], [0, 5], [2, 5], [9, 10]];
  assert.deepEqual(measureOverlap(intervals), {
    peakActive: 2, meanActive: 1.2, medianActive: 1, peakMs: 3, spanMs: 10,
  });
});

test('worker hooks bound elapsed time even when Playwright duration crosses the next start', async () => {
  const { measureWorkerTiming } = await import('./overlap.mjs');
  const { default: StepProbe } = await import('./step-probe.cjs');
  const probe = new StepProbe();
  probe.onBegin();
  const attempts = new Map();
  for (const [id, workerIndex, start, end, duration] of [
    ['a', 0, 100, 500, 800], ['b', 0, 500, 600, 100], ['c', 1, 200, 550, 350],
  ]) {
    const result = { workerIndex, parallelIndex: workerIndex, duration, status: 'passed', retry: 0, steps: [
      { category: 'hook', title: 'Before Hooks', startTime: new Date(start), duration: 10 },
      { category: 'test.step', title: 'After Hooks', startTime: new Date(start + 10), duration: 10 },
      { category: 'hook', title: 'After Hooks', startTime: new Date(end - 10), duration: 10 },
    ] };
    attempts.set(id, result);
    probe.onTestEnd({ id }, result);
  }
  const rows = probe.tests;
  const measured = measureWorkerTiming(rows, attempts, 2);
  assert.equal(measured.peakActive, 2);
  assert.equal(measured.meanActive, 1.7);
  assert.equal(measured.spanMs, 500);
  assert.deepEqual(measured.durationsMs.toSorted((a, b) => a - b), [100, 350, 400]);
  const invalid = tests => assert.throws(() => measureWorkerTiming(tests, attempts, 2));
  invalid(rows.slice(1));
  invalid([rows[0], rows[0], rows[2]]);
  for (const change of [{ start: 499 }, { end: null }, { end: 490 }, { retry: 1 }, { workerIndex: 1 }, { parallelIndex: 1 }])
    invalid([rows[0], { ...rows[1], ...change }, rows[2]]);
});

test('scope races only format a captured stack on close and retain the original caller', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', `
    require('./packages/millwright/src/patchLoader.js');
    const { LongStandingScope } = require('playwright-core/lib/coreBundle').iso;
    const scope = new LongStandingScope();
    const NativeError = Error;
    let reads = 0;
    global.Error = class extends NativeError {
      constructor(...args) {
        super(...args);
        const { get } = Object.getOwnPropertyDescriptor(this, 'stack');
        Object.defineProperty(this, 'stack', {
          configurable: true, get() { reads++; return get.call(this); },
          set(value) { Object.defineProperty(this, 'stack', { value, writable: true }); }
        });
      }
    };
    async function userCall() { await scope.race(new Promise(() => {})); }
    (async () => {
      await scope.race(Promise.resolve());
      const pending = userCall().catch(e => e.stack);
      const beforeClose = reads;
      global.Error = NativeError;
      scope.close(new Error('target closed'));
      const stack = await pending;
      const closed = await scope.race(new Promise(() => {})).catch(e => e.stack);
      const safe = await scope.safeRace(new Promise(() => {}), 'fallback');
      console.log(JSON.stringify({beforeClose, stack, closed, safe}));
    })();
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, MILLWRIGHT_EXPERIMENT_RACE_STACKS: '1' } });
  const result = JSON.parse(stdout);
  assert.match(result.stack, /target closed[\s\S]*userCall/);
  assert.match(result.closed, /target closed[\s\S]*LongStandingScope\.race/);
  assert.equal(result.safe, 'fallback');
  assert.equal(result.beforeClose, 0);
});

// @provenance verification: examples
// @provenance rule: rule_mw_step_locations
// @provenance rule: rule_mw_error_locations
test('ESM failures keep stock TypeScript locations across virtual worker restarts', async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cwd = fs.mkdtempSync(path.join(root, 'bench', 'esm-errors-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'playwright.config.cjs'), `
    module.exports = { retries: 0, workers: 1, reporter: 'json',
      use: { trace: 'on', launchOptions: { executablePath: process.env.CHROME_BIN } } };
  `);
  fs.writeFileSync(path.join(cwd, 'failure.spec.ts'), `
    import { test, expect } from '@playwright/test';
    async function checkout() {
      await test.step('checkout', async () => {
        expect('pending').toBe('paid');
      }, { box: true });
    }
    test('boxed', async () => {
      await checkout();
    });
    test('API', async ({ page }) => {
      await page.setContent('<input type=checkbox>');
      await page.locator('input').fill('invalid');
    });
    test.extend<{ foo: string }>({
      foo: async ({}, use) => { throw new Error('Fixture failed'); }
    })('fixture', async ({ foo }) => {});
  `);
  async function run(name, args) {
    const report = path.join(cwd, `${name}.json`);
    await assert.rejects(promisify(execFile)(process.execPath, [...args, 'test', '--output', name], {
      cwd, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report, CHROME_BIN: resolveChromiumExecutable(),
        MILLWRIGHT_MEGA_STACK: name === 'virtual' ? '0' : undefined },
    }), { code: 1 });
    const { suites, stats } = JSON.parse(fs.readFileSync(report));
    assert.equal(stats.unexpected, 3);
    return Promise.all(suites[0].specs.map(async spec => {
      const result = spec.tests[0].results[0];
      const trace = result.attachments.find(a => a.name === 'trace');
      const { stdout } = await promisify(execFile)('unzip', ['-p', trace.path, 'test.trace']);
      const stacks = stdout.trim().split('\n').map(s => JSON.parse(s)).filter(e => e.stack?.length)
        .map(e => [e.title, e.stack]);
      return { location: result.error.location, stack: stripVTControlCharacters(result.error.stack), stacks };
    }));
  }
  const stock = await run('stock', [path.join(root, 'node_modules/@playwright/test/cli.js')]);
  assert.deepEqual(stock.map(e => e.location.line), [9, 13, 16]);
  const virtual = await run('virtual', [path.join(root, 'packages/millwright/bin/millwright.mjs'),
    '--no-config', '--worker-isolation=virtual', '--lazy-paint']);
  assert.deepEqual(virtual, stock);
  const fast = await run('fast', [path.join(root, 'packages/millwright/bin/millwright.mjs'),
    '--no-config', '--worker-isolation=virtual', '--lazy-paint']);
  assert.deepEqual(fast, stock);
});

// @provenance verification: examples
// @provenance rule: rule_mw_step_locations
for (const comparison of ['CPU', 'Protocol', 'Focused protocol'])
test(`${comparison} comparisons preserve boxed and API step locations and CDP payloads`, async (t) => {
  const protocol = comparison !== 'CPU';
  const focused = comparison === 'Focused protocol';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-cpu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const specs = path.join(dir, 'tests/playwright/e2e');
  fs.mkdirSync(specs, { recursive: true });
  fs.writeFileSync(path.join(specs, 'reporting.spec.ts'), `
    const { test, expect } = require('@playwright/test');
    test('location', async ({ page }) => {
      await test.step('boxed', async () => {
        const payload = '🏭\\0'.repeat(30000);
        if (process.env.MILLWRIGHT_V8_CODE_CACHE === '1' && process.env.MILLWRIGHT_MEGA_STACK === '1') expect(page.context().__bwV8Slot?.prewarmed).toBe(true);
        expect(await page.evaluate(s => s, payload)).toBe(payload);
      }, { box: true });
      await page.setContent('<button>Ready</button>');
      await page.locator('button').click();
      ${focused ? `await page.evaluate(() => {
          const gl = document.createElement('canvas').getContext('webgl');
          gl.clearColor(1, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const pixel = new Uint8Array(4);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          if (pixel.join() !== '255,0,0,255') throw new Error('WebGL readback: ' + pixel);
          // (module (func (export "answer") (result i32) i32.const 42))
          const wasm = new WebAssembly.Module(new Uint8Array([
            0,97,115,109,1,0,0,0, 1,5,1,96,0,1,127, 3,2,1,0,
            7,10,1,6,97,110,115,119,101,114,0,0, 10,6,1,4,0,65,42,11,
          ]));
          if (new WebAssembly.Instance(wasm).exports.answer() !== 42) throw new Error('Wasm execution failed');
      });
      const fs = require('node:fs');
      const reference = ${JSON.stringify(path.join(dir, 'stock.png'))};
      const png = await page.screenshot();
      if (!fs.existsSync(reference)) fs.writeFileSync(reference, png);
      if (!png.equals(fs.readFileSync(reference))) throw Error('PNG differs from stock');` : ''}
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
  ], { cwd: dir, env: { ...process.env, BENCH_CPU_SWEEP: String(!protocol), BENCH_PROTOCOL_SWEEP: String(protocol), BENCH_PROBE: 'true',
    BENCH_PROTOCOL_CANDIDATES: focused ? 'protocol-combined,stacks,node-fastpath,cbor-profile,wave0-pace,v8-safe,page-lifecycle,chromium-combo,v8-optin,mega-stack,mega-stack-acf,v8cc-fast,v8cc-20ms,packed-https' : '',
    BENCH_SKIP_PSS: 'true', GITHUB_STEP_SUMMARY: '' } });
  const { rows, meta } = JSON.parse(fs.readFileSync(path.join(dir, 'reports/results.json')));
  assert.deepEqual(rows.map(r => r.arm), focused ? [
    'stock', 'millwright', 'protocol-combined', 'stacks', 'node-fastpath', 'cbor-profile', 'wave0-pace', 'v8-safe', 'page-lifecycle', 'chromium-combo', 'v8-optin', 'mega-stack', 'mega-stack-acf', 'v8cc-fast', 'v8cc-20ms', 'packed-https', 'repeat-control',
  ] : protocol ? [
    'stock', 'millwright', 'one-write', 'cbor', 'locator', 'window', 'stacks', 'protocol-combined', 'repeat-control',
  ] : [
    'stock', 'millwright', 'step-stacks', 'stacks', 'no-stream', 'v8-cache', 'v8-no-stream', 'combined', 'repeat-control',
  ]);
  assert.deepEqual(Object.keys(meta.cpuVariants), rows.map(r => r.arm));
  const locations = row => row.diagnostics.coordinator.tests[0].steps
    .filter(s => s.category !== 'hook').map(s => [s.title, s.location?.line, s.location?.column, s.location?.file]);
  assert.deepEqual(locations(rows[0]).map(([, line]) => line), focused ? [4, 9, 10, 11, 27] : [4, 9, 10]);
  for (const row of rows) {
    assert.ok(row.strictPass);
    assert.equal(row.timingSource, 'worker-hooks');
    assert.ok(row.playwrightTiming.p95Ms > 0);
    assert.deepEqual(locations(row), locations(rows[0]), row.arm);
    if (protocol) {
      const log = fs.readFileSync(path.join(dir, `reports/run-${row.arm}-w1.log`), 'utf8');
      assert.equal(log.includes('[protocol] binary reply'), ['cbor', 'protocol-combined', 'cbor-profile'].includes(row.arm));
      const codec = row.diagnostics.codec;
      if (row.arm === 'cbor-profile') {
        assert.ok(codec.encode.calls > 0 && codec.decode.calls >= codec.encode.calls);
        assert.ok(codec.encode.bytes > 100000 && codec.framing.bytes > 100000);
        // Short operations can fall entirely between thread CPU accounting ticks.
        for (const phase of [codec.encode, codec.framing, codec.decode]) {
          assert.ok(phase.calls > 0);
          assert.ok(Number.isSafeInteger(phase.cpuUs) && phase.cpuUs >= 0);
        }
      } else {
        assert.equal(codec, undefined);
      }
      assert.equal(log.includes('[protocol] locator read'), ['locator', 'protocol-combined'].includes(row.arm));
      assert.equal(log.includes('[protocol] window overlap'), row.arm === 'window');
    }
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
    test.describe('nested', () => { test('two', async () => {}); });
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
