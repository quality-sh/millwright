const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const http = require('node:http');
const { setImmediate: tick } = require('node:timers/promises');
const { SchedulerBridge } = require('../packages/millwright/src/schedulerBridge');
const { WorkStealClient } = require('../packages/millwright/src/workStealClient');
const { SharedAssetProxy } = require('../packages/millwright/src/assetCache');
const { PackedRendererPool } = require('../packages/millwright/src/packedRendererPool');
const { V8CodeCachePool } = require('../packages/millwright/src/v8CodeCachePool');

// @provenance verifies: rule_mw_pool_crash_respawn
// @provenance verification: examples
// @provenance rule: rule_mw_pool_flight
test('packed cold misses share failure and retry with a fresh context', async () => {
  const pool = new PackedRendererPool();
  let calls = 0;
  const browser = { async newContext() { if (++calls === 1) throw Error('fault'); return new EventEmitter(); } };
  const get = () => pool._getSharedContext(browser, 'key', {});
  await Promise.all([assert.rejects(get(), /fault/), assert.rejects(get(), /fault/)]);
  const [a, b] = await Promise.all([get(), get()]);
  assert.equal(a, b);
  assert.equal(calls, 2);
});

test('persistent profiles are exclusive, failed seeds and launches can retry', async t => {
  process.env.MILLWRIGHT_V8_CODE_CACHE = '1';
  process.env.MILLWRIGHT_V8_PRESEED_URL = 'http://localhost';
  t.after(() => { delete process.env.MILLWRIGHT_V8_CODE_CACHE; delete process.env.MILLWRIGHT_V8_PRESEED_URL; });
  const pool = new V8CodeCachePool();
  let seeds = 0, launches = 0;
  pool._warmSeed = async () => { if (++seeds === 1) throw Error('seed'); return 'dir'; };
  pool._createSlot = async () => { await tick(); if (++launches === 1) throw Error('launch'); return { leased: true }; };
  const get = () => pool.acquire({}, 'chromium', 1, {}, {}, false, false);
  await assert.rejects(get(), /seed/);
  await assert.rejects(get(), /launch/);
  assert.deepEqual(await Promise.all([get(), get()]), [{ leased: true }, null]);
  assert.equal(launches, 2);
  assert.equal(seeds, 2);
});

test('late failure cannot evict a replacement flight', async () => {
  const { singleFlight } = require('../packages/millwright/src/singleFlight');
  const map = new Map();
  const old = singleFlight(map, 'key', async () => { throw Error('old'); });
  const replacement = Promise.resolve(42);
  map.set('key', replacement);
  await assert.rejects(old, /old/);
  assert.equal(map.get('key'), replacement);
});

// @provenance verifies: rule_mw_ws_lease_fencing
for (const [reply, state] of [[true, 'acknowledged'], [false, 'rejected'], ['bad', 'indeterminate'], [null, 'indeterminate']]) {
  test(`lease response ${reply} -> ${state}`, async () => {
    const pending = Promise.withResolvers();
    const client = new WorkStealClient(() => pending.promise);
    const lease = { leaseId: 1, startMs: Date.now() };
    client._activeLeases.set(1, lease);
    const result = client.finishLease(lease);
    assert.equal(lease.completionState, 'submitted');
    assert.equal(client.completedCount, 0);
    if (reply === null) pending.reject(Error('lost reply'));
    else pending.resolve({ accepted: reply, stop: false });
    assert.equal((await result).state, state);
    assert.equal(lease.completionState, state);
    assert.equal(client.completedCount, Number(reply === true));
    assert.equal(client._activeLeases.size, 0);
  });
}

function bridge(t, callback = () => {}) {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: t.mock.fn() });
  const sched = new SchedulerBridge(() => proc);
  sched._enabled = sched._adaptive = true;
  const before = process.listenerCount('exit');
  t.after(() => assert.equal(process.listenerCount('exit'), before));
  sched.init(8, callback);
  return { proc, sched, reply: msg => proc.stdout.write(JSON.stringify(msg) + '\n') };
}
for (const fault of ['error', 'exit', 'stdin', 'json', 'schema', 0, -1, 1.2, 9]) test(`scheduler disables failed pipe: ${fault}`, async t => {
  const { proc, sched, reply } = bridge(t);
  if (fault === 'error' || fault === 'exit') proc.emit(fault, Error('spawn'));
  else if (fault === 'stdin') proc.stdin.emit('error', Error('EPIPE'));
  else if (fault === 'json') proc.stdout.write('bad\n');
  else reply({ ok: fault === 'schema' ? 'yes' : true, target_workers: fault === 'schema' ? 1 : fault, mem_ratio: 0.1 });
  assert.equal(sched.shouldThrottle(99), false);
  assert.equal(await sched.shutdown(), false);
});

test('callback errors are distinct; shutdown waits for final reply', async t => {
  const { sched, reply } = bridge(t, () => { throw Error('callback'); });
  sched._targetWorkers = 1;
  reply({ ok: true, target_workers: 2, mem_ratio: 0.1 });
  assert.equal(sched.targetWorkers(), 2);
  let done = false;
  const closing = sched.shutdown().then(ok => { done = true; return ok; });
  reply({ ok: true, target_workers: 2, dispatches: 0, completions: 0, active: 0, violations: 0, shed_events: 0, increase_events: 0 });
  await tick();
  assert.equal(done, false);
  reply({ ok: true });
  assert.equal(await closing, true);
});

// @provenance verification: examples
// @provenance rule: rule_mw_scheduler_protocol
test('scheduler timeout kills unresponsive child', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sched, proc } = bridge(t);
  const result = sched.shutdown();
  t.mock.timers.tick(5000);
  assert.equal(await result, false);
  assert.equal(proc.kill.mock.callCount(), 1);
});

// @provenance verifies: rule_mw_proxy_rfc9111_cacheability
test('cache deducts corrected age including transfer and sends resident age', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const proxy = new SharedAssetProxy();
  const store = (age, date) => proxy._store('asset', {}, 200, '', { age, date: new Date(date).toUTCString() }, Buffer.from('abc'), { ttlSeconds: 10 }, 97000, 98000);
  assert.equal(store('1', 89000), null);
  assert.equal(store('7', 98000), null);
  assert.equal(store('3', 98000).expiresAt, 104000);
  t.mock.timers.tick(1000);
  assert.equal(proxy._lookup('asset', {}).headers.age, '7');
  await proxy.close();
  assert.equal(proxy.stats().cachedBytes, 0);
  assert.equal(proxy.stats().entries, 0);
});

test('close during listen leaves no orphan listener', async () => {
  const proxy = new SharedAssetProxy();
  await Promise.all([proxy.ensureStarted(), proxy.close()]);
  assert.equal(proxy.url(), null);
});

function transport(t) {
  const proxy = new SharedAssetProxy();
  const upstream = new PassThrough();
  const request = t.mock.method(http, 'request', () => upstream);
  const fetch = () => {
    const res = new PassThrough();
    res.writeHead = () => {};
    const req = Object.assign(Readable.from([]), { method: 'GET', url: 'http://example.org/file.js', headers: {} });
    proxy._handleHttpRequest(req, res);
    return res;
  };
  return { proxy, request, upstream, fetch };
}
for (const cause of ['timeout', 'close']) test(`hung cold fetch settles all waiters on ${cause}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { proxy, request, upstream, fetch } = transport(t);
  const clients = [fetch(), fetch()];
  if (cause === 'close') await proxy.close();
  else t.mock.timers.tick(60000);
  await tick();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(proxy._inflight.size, 0);
  assert.ok(upstream.destroyed && clients.every(c => c.destroyed));
});

test('overflow pauses upstream until downstream drain', async t => {
  const { request, fetch } = transport(t);
  const res = fetch();
  const body = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'cache-control': 'max-age=60' } });
  request.mock.calls[0].arguments[1](body);
  body.write(Buffer.alloc(1024));
  body.write(Buffer.alloc(10 * 1024 * 1024));
  assert.ok(body.isPaused());
  res.resume();
  await tick();
  assert.ok(!body.isPaused());
  body.end();
});

test('scheduler rejects a fatal reply while draining instead of treating it as quit', async t => {
  const logs = t.mock.method(console, 'error', () => {});
  const { sched, reply } = bridge(t);
  reply({ ok: true, target_workers: 1, mem_ratio: 0.25 });
  const done = sched.shutdown();
  reply({ ok: false, error: 'invalid_command' });
  assert.equal(await done, false);
  assert.match(logs.mock.calls.flatMap(c => c.arguments).join(' '), /invalid_command/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_cache_age
test('age bound from client applies to a fresh cached representation', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const proxy = new SharedAssetProxy();
  proxy._store('asset', {}, 200, '', { age: '10' }, Buffer.from('abc'), { ttlSeconds: 60 });
  assert.equal(proxy._lookup('asset', { 'cache-control': 'max-age=5' }), null);
  assert.ok(proxy._lookup('asset', { 'cache-control': 'max-age=10' }));
});

// @provenance verification: examples
// @provenance rule: rule_mw_cache_abort
test('mid-body reset destroys all coalesced callers and never stores a partial asset', async t => {
  const { request, fetch, proxy } = transport(t);
  const clients = [fetch(), fetch()];
  const body = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'cache-control': 'max-age=60' } });
  request.mock.calls[0].arguments[1](body);
  body.write('partial');
  body.emit('aborted');
  body.emit('end');
  await tick();
  assert.ok(clients.every(c => c.destroyed));
  assert.equal(proxy._inflight.size, 0);
  assert.equal(proxy.stats().entries, 0);
});
