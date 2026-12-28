const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');
const { sharedBrowserPool } = require('../packages/millwright/src/asyncContext');
const { WarmContextPool } = require('../packages/millwright/src/warmPool');
const { WorkStealClient, workStealClient } = require('../packages/millwright/src/workStealClient');
const { schedulerBridge } = require('../packages/millwright/src/schedulerBridge');
const { PackedRendererPool } = require('../packages/millwright/src/packedRendererPool');

// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
test('concurrent misses share even a failed launch; next acquire retries', async () => {
  let calls = 0;
  const pw = { chromium: { async launch() {
    if (++calls === 1) throw Error('fault');
    return { once() {}, isConnected: () => true, async close() {} };
  } } };
  const acquire = () => sharedBrowserPool.acquire(pw, 'chromium', 0, {});
  const results = await Promise.allSettled([acquire(), acquire()]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
  const [a, b] = await Promise.all([acquire(), acquire()]);
  assert.equal(a, b);
  assert.equal(calls, 2);
  await sharedBrowserPool.closeAll();
});

test('partial launch rolls back early and late servers', async () => {
  const { BrowserPool } = await import('../packages/millwright/src/browserPool.mjs');
  let i = 0, closed = 0;
  const pool = new BrowserPool({ async launchServer() {
    const index = i++;
    if (index === 1) throw Error('launch fault');
    if (index === 2) await tick();
    return { async close() { closed++; } };
  } }, { rootCount: 3 });
  await assert.rejects(pool.start(), /launch fault/);
  assert.equal(closed, 2);
});

// @provenance verification: examples
// @provenance rule: rule_mw_warm_context_purity
for (const fail of [true, false]) test(`drain waits for pending page, failure=${fail}`, async () => {
  let closed = 0;
  const pool = new WarmContextPool(1);
  const browser = { isConnected: () => true, async newContext() {
    return { async newPage() { await tick(); if (fail) throw Error('page fault'); return {}; }, async close() { closed++; } };
  } };
  pool._scheduleRefill(browser, 'key', {}, true);
  await tick();
  await pool.drainAll();
  assert.equal(closed, 1);
  assert.equal(pool._allWarm.size, 0);
});

// @provenance verification: examples
// @provenance rule: rule_mw_ws_lease_fencing
// @provenance rule: rule_mw_lease_release
test('catalog mismatch sends only a fenced release', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url.split('/').pop());
    res.end(JSON.stringify({ action: 'run', group_key: 'unknown', lease_id: 42 }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const client = new WorkStealClient();
  client._coordUrl = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(client.claimNext([]), /unknown/);
  assert.deepEqual(requests, ['claim', 'release']);
  assert.equal(client.completedCount, 0);
});

// Exercise the installed patch against the real, private Playwright dispatcher.
function dispatcher() {
  require('../packages/millwright/src/patchLoader');
  const filename = path.join(path.dirname(require.resolve('playwright/package.json')), 'lib/runner/index.js');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(fs.readFileSync(filename, 'utf8') + '\nmodule.exports = Dispatcher;', filename);
  return new mod.exports({ config: { projects: [], config: { workers: 1 } }, reporter: {}, hasReachedMaxFailures: () => false });
}

test('all-skipped group completes its lease and stops heartbeats', { timeout: 2000 }, async t => {
  const d = dispatcher();
  const skipped = { expectedStatus: 'skipped', annotations: [], _appendTestResult: () => ({}), outcome: () => 'skipped' };
  const lease = { leaseId: 1, pendingLocalJobs: 1 };
  const group = { tests: [skipped], __bwLease: lease };
  t.mock.method(workStealClient, 'isEnabled', () => true);
  t.mock.method(workStealClient, 'register', async () => {});
  let claimed = false;
  t.mock.method(workStealClient, 'isDrained', () => claimed);
  t.mock.method(workStealClient, 'claimNext', async () => {
    claimed = true;
    return { action: 'run', group, lease };
  });
  const finish = t.mock.method(workStealClient, 'finishLease', async () => {
    assert.ok(workStealClient._heartbeatTimer);
    return { accepted: true, stop: false };
  });
  await d.run([group]);
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(workStealClient._heartbeatTimer, null);
});

test('rejected worker frees slot and rejects dispatcher', { timeout: 2000 }, async t => {
  const d = dispatcher();
  const complete = t.mock.method(schedulerBridge, 'onComplete', () => {});
  d._runJobInWorker = async () => { throw Error('worker fault'); };
  await assert.rejects(d.run([{ tests: [] }]), /worker fault/);
  assert.equal(d._workerSlots[0].jobDispatcher, undefined);
  assert.equal(complete.mock.callCount(), 1);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
// @provenance rule: rule_mw_packed_facade
test('packed facade denies shared mutators including future methods and replays bindings', async t => {
  process.env.MILLWRIGHT_PACK_RENDERERS = '1';
  process.env.MILLWRIGHT_SHARED_PROXY_URL = 'http://localhost';
  t.after(() => { delete process.env.MILLWRIGHT_PACK_RENDERERS; delete process.env.MILLWRIGHT_SHARED_PROXY_URL; });
  const calls = [];
  const shared = { async addCookies() { calls.push('leak'); }, once() {}, async newPage() { return {
    once() {}, on() {}, goto() {}, url() {}, mainFrame() {},
    async exposeFunction(name) { calls.push(name); }, async exposeBinding(name) { calls.push(name); },
  }; } };
  const methods = ['setOffline', 'setExtraHTTPHeaders', 'grantPermissions', 'clearPermissions', 'setGeolocation', 'setHTTPCredentials', 'futureMutator'];
  for (const name of methods) shared[name] = () => calls.push(name);
  const pool = new PackedRendererPool();
  const ctx = await pool.acquire({ isConnected: () => true, newContext: async () => shared }, 'chromium', {});
  for (const name of methods) assert.throws(() => ctx[name](), /isolateTests/);
  await assert.rejects(ctx.addCookies([{ name: 'leak', domain: 'unrelated.example', value: 'yes', path: '/' }]), /isolateTests/);
  await ctx.exposeFunction('fn', () => {});
  await ctx.exposeBinding('binding', () => {});
  await ctx.newPage();
  assert.deepEqual(calls, ['fn', 'binding']);
});

// @provenance verification: examples
// @provenance rule: rule_mw_patch_count
for (const stack of ['1', '0']) test(`static patches have unique targets, mega-stack=${stack}`, () => {
  const result = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const Module = require('node:module');
    const assert = require('node:assert/strict');
    const compile = Module.prototype._compile;
    Module.prototype._compile = function(source, file) {
      if (file.includes('/node_modules/playwright')) return source;
      return compile.call(this, source, file);
    };
    require('./packages/millwright/src/patchLoader');
    for (const file of ['playwright/lib/globals.js', 'playwright/lib/matchers/expect.js', 'playwright/lib/common/index.js',
        'playwright/lib/worker/workerProcessEntry.js', 'playwright/lib/runner/index.js', 'playwright/lib/index.js',
        'playwright-core/lib/coreBundle.js', 'playwright-core/lib/utilsBundle.js']) {
      const filename = process.cwd() + '/node_modules/' + file;
      const source = fs.readFileSync(filename, 'utf8');
      const patch = s => new Module()._compile(s, filename);
      const patched = patch(source);
      if (file.endsWith('coreBundle.js')) {
        const start = patched.indexOf('function validateBrowserContextOptions(');
        const end = patched.indexOf('function verifyClientCertificates(', start);
        const validate = require('node:vm').runInNewContext(patched.slice(start, end) + 'validateBrowserContextOptions');
        validate({}, {});
        assert.throws(() => validate({ ignoreHTTPSErrors: true }, {}), /--strict-isolation/);
        assert.throws(() => validate({ clientCertificates: [{}] }, {}), /--strict-isolation/);
        assert.throws(() => patch(source + source), /expected 1/i);
      }
    }
  `], { encoding: 'utf8', env: { ...process.env, MILLWRIGHT_MEGA_STACK: stack, MILLWRIGHT_STRICT_ISOLATION: '1' } });
  assert.equal(result.status, 0, result.stderr.slice(0, 1000));
});

for (const mode of ['virtual', 'thread', 'process']) test(`CLI false overrides inherited flags in ${mode}`, t => {
  const dir = fs.mkdtempSync(path.join(__dirname, 'cli-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'playwright.config.cjs');
  fs.writeFileSync(config, `console.log('PROBE', process.env.MILLWRIGHT_ADAPTIVE, process.env.MILLWRIGHT_WARM_CONTEXTS, process.env.MILLWRIGHT_STRICT_ISOLATION); module.exports = {};`);
  const result = spawnSync(process.execPath, ['packages/millwright/bin/millwright.mjs', 'test', '--list', '--pass-with-no-tests', '-c', config,
    '--browser-roots=0', '--worker-isolation=' + mode, '--no-adaptive', '--no-warm-contexts', '--strict-isolation'],
    { encoding: 'utf8', env: { ...process.env, MILLWRIGHT_ADAPTIVE: '1', MILLWRIGHT_WARM_CONTEXTS: '1' } });
  assert.match(result.stdout, /PROBE 0 0 1/, result.stderr || result.stdout);
});

test('unowned dispatcher rejections are visible to the parent', () => {
  const result = spawnSync(process.execPath, ['-e', `
    require('./packages/millwright/src/asyncContext').installProcessHooks();
    Promise.reject(Error('unowned dispatcher fault'));
  `], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unowned dispatcher fault/);
});

test('unexecuted job is released and never completed', async t => {
  const d = dispatcher();
  const release = t.mock.method(workStealClient, 'releaseLease', async () => {});
  const finish = t.mock.method(workStealClient, 'finishLease', async () => ({}));
  d._runJobInWorker = async () => { throw Error('startup failure'); };
  await assert.rejects(d.run([{ tests: [], __bwLease: { pendingLocalJobs: 1 } }]), /startup failure/);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(finish.mock.callCount(), 0);
});

// @provenance verification: examples
// @provenance rule: rule_mw_patch_disk
test('warm patches preserve stacks, reject changed inputs and recover from corruption', t => {
  if (!Module.enableCompileCache) return t.skip('Node compile cache unavailable');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mw-patches-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = () => {
    const child = spawnSync(process.execPath, ['--enable-source-maps', '-e', `
      const Module = require('node:module');
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      require('./packages/millwright/src/patchLoader');
      const file = require.resolve('playwright-core/package.json').replace('package.json', 'lib/coreBundle.js');
      const source = fs.readFileSync(file, 'utf8');
      require(file);
      assert.throws(() => new Module()._compile(source + source, file), /expected 1/);
      const mod = new Module(file);
      mod.filename = file;
      mod.paths = Module._nodeModulePaths(require('node:path').dirname(file));
      assert.throws(() => mod._compile(source + '\\nthrow new Error("stack probe")', file), e => {
        assert.equal(e.message, 'stack probe');
        assert.ok(e.stack.includes(file + ':'));
        console.log(e.stack.split('\\n')[1]);
        return true;
      });
    `], { encoding: 'utf8', env: { ...process.env, MILLWRIGHT_PATCH_CACHE: '1', NODE_COMPILE_CACHE: dir } });
    assert.equal(child.status, 0, child.stderr.slice(-900));
    return child.stdout;
  };
  const cold = run();
  const files = fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.mwpatch'));
  assert.ok(files.length >= 2);
  const file = path.join(dir, files[0]);
  const stat = fs.statSync(file);
  assert.equal(run(), cold);
  assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  fs.writeFileSync(file, 'corrupt');
  assert.equal(run(), cold);
  assert.equal(fs.statSync(file).size, stat.size);
});

// @provenance verification: examples
// @provenance rule: rule_mw_wave_reservation
for (const cancel of [true, false]) test(`wave zero reservation, cancel=${cancel}`, async t => {
  const d = dispatcher();
  d._testRun.config.config.workers = 4;
  const schedule = d._scheduleJob;
  d._scheduleJob = function() { this._bwPace = true; schedule.call(this); };
  const events = [];
  t.mock.method(schedulerBridge, 'onDispatch', slot => events.push(['start', slot, Date.now()]));
  t.mock.method(schedulerBridge, 'onComplete', (slot, ms) => events.push(['end', slot, ms]));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  d._runJobInWorker = async () => true;
  const done = d.run([{ tests: [] }, { tests: [] }]);
  await tick();
  assert.deepEqual(events, [['start', 0, 1000], ['end', 0, 0]]);
  if (cancel) await d.stop();
  else t.mock.timers.tick(200);
  await done;
  assert.deepEqual(events.slice(2), cancel ? [] : [['start', 1, 1200], ['end', 1, 0]]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_lease_ack
for (const state of ['rejected', 'indeterminate']) test(`dispatcher reports ${state} completion`, async t => {
  const d = dispatcher();
  d._runJobInWorker = async () => true;
  t.mock.method(workStealClient, 'finishLease', async () => ({ state, accepted: false }));
  await assert.rejects(d.run([{ tests: [], __bwLease: { pendingLocalJobs: 1 } }]), new RegExp(state));
});
