import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { MessageChannel, Worker } from 'node:worker_threads';
import { chromium } from 'playwright-core';
import { launchProfile, Supervisor } from '../src/engine.ts';
import { browserLifetime } from '../src/browser-events.ts';
import { active } from '../src/dsl.ts';
import { pool } from '../src/client.ts';
import { packedContext, navigate } from '../src/packed.ts';
import { beforeClose, protect } from '../src/isolation.ts';
import { read } from './read.mjs';

const native = { skip: !process.env.MW_CDP_SHIM && !process.env.MW_PACKED_PROXY, timeout: 45000 };
const options = { baseURL: 'http://127.0.0.1' };
const origin = 'https://abcd.localhost';

// @provenance verification: examples
// @provenance rule: rule_mw_shim_cbor
test('a JavaScript string with lone surrogates cannot disconnect another client', native, async t => {
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const {port1, port2} = new MessageChannel();
  t.after(() => port1.close());
  const ready = once(port1, 'message');
  await supervisor.serve({key: 'unicode', options:{}, port:port2});
  const [{endpoint}] = await ready;
  const first = await chromium.connect(endpoint);
  const second = await chromium.connect(endpoint);
  t.after(() => Promise.all([first.close(), second.close()]));
  const page = await first.newPage();
  const sibling = await second.newPage();
  const text = '😀\ud800\\ud800\0\udfff末' +
    Array.from({length:2048}, (_, i) => String.fromCharCode(0xd800+i)).join('"\\\t');
  assert.equal(await page.evaluate(x => x, text), text);
  assert.equal(await sibling.evaluate(() => 42), 42);
});

test('lifecycle logging refuses symlinks and records a child that already exited', async t => {
  const dir = await mkdtemp(resolve('mw-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', 'process.exit(23)']);
  await once(child, 'close');
  const server = { process: () => child, kill: () => assert.fail('child already exited') };
  const target = dir + '/target';
  await writeFile(target, 'untouched');
  await symlink(target, dir + '/link');
  await browserLifetime(server, dir + '/link')('shutdown');
  assert.equal(await readFile(target, 'utf8'), 'untouched');
  const path = dir + '/events';
  await browserLifetime(server, path)('shutdown');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const rows = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.event, r.code, r.reason]), [['exit', 23, 'unexpected']]);
});

test('concurrent shutdown requests stop and log a live browser once', async t => {
  const dir = await mkdtemp(resolve('mw-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  t.after(() => child.kill());
  const done = once(child, 'close');
  const path = dir + '/events';
  const stop = browserLifetime({ process: () => child, kill: () => { child.kill(); return done; } }, path);
  await Promise.all([stop('proxy-exit'), stop('shutdown')]);
  const rows = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.event, r.reason]), [['ready', undefined], ['stop','proxy-exit'], ['exit','proxy-exit']]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_shim_cbor
test('persistent browser diagnostics report the actual Chromium exit signal', native, async t => {
  const dir = await mkdtemp(resolve('mw-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = dir + '/events';
  const profile = await launchProfile({env:{ MW_BROWSER_EVENTS: path }}, '');
  t.after(() => profile.close());
  const rows = async () => (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  const session = await profile.context.browser().newBrowserCDPSession();
  const {processInfo} = await session.send('SystemInfo.getProcessInfo');
  const pid = processInfo.find(p => p.type === 'browser').id;
  const closed = once(profile.context, 'close');
  process.kill(pid, 'SIGKILL');
  await closed;
  const events = await rows();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok(events.some(r => r.event === 'chrome-start' && r.pid === pid));
  assert.ok(events.some(r => r.event === 'chrome-exit' && r.pid === pid && r.signal === 9 && r.code === null));
});

// @provenance verification: examples
// @provenance rule: rule_mw_shim_cbor
test('Chrome pipe EOF preserves the child exit status before notifying Playwright', native, async t => {
  const dir = await mkdtemp(resolve('mw-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = dir + '/events';
  const chrome = dir + '/chrome.cjs';
  await writeFile(chrome, `#!/usr/bin/env node
    const pipe = new (require('node:net').Socket)({fd:3, readable:true, writable:true, allowHalfOpen:true});
    pipe.on('data', data => {
      if (data.includes(0)) pipe.end('{"id":-2000000000,"result":{"product":"Chrome"}}\\0');
    });
    pipe.on('end', () => process.exit(42));
  `, {mode:0o700});
  const shim = spawn(process.env.MW_CDP_SHIM, [], {
    env: {...process.env, MW_BROWSER_EVENTS:path, MW_PIPE_FORMAT:'json', MW_REAL_CHROME:chrome},
    stdio:['ignore','ignore','inherit','pipe','pipe'],
  });
  t.after(() => shim.kill());
  const done = once(shim,'exit');
  shim.stdio[4].resume();
  await once(shim.stdio[4],'end');
  const events = (await readFile(path,'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(await done, [0, null]);
  assert.ok(events.some(r => r.event === 'chrome-exit' && r.code === 42 && r.signal === null), JSON.stringify(events));
});

async function frameBrowser(t, env = {}) {
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const {port1, port2} = new MessageChannel();
  t.after(() => port1.close());
  const ready = once(port1, 'message');
  await supervisor.serve({key: 'frames', options: {args: ['--enable-automation'], env}, port: port2});
  const [{endpoint}] = await ready;
  const browser = await chromium.connect(endpoint);
  t.after(() => browser.close());
  const {server} = await supervisor.roots.get('frames').ready;
  const errors = [];
  const lines = createInterface({input: server.process().stderr});
  server.process().once('close', () => lines.close());
  lines.on('line', line => {
    if (/Got overlapping IssueExternalBeginFrame|GPU process exited unexpectedly/.test(line)) errors.push(line);
  });
  const session = await browser.newBrowserCDPSession();
  const gpu = async () => (await session.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'GPU').id;
  const {arguments: args} = await session.send('Browser.getBrowserCommandLine');
  assert.ok(args.includes('--remote-debugging-pipe=cbor'));
  return {browser, gpu, errors, args};
}

// @provenance verification: examples
// @provenance rule: rule_mw_render_callbacks
test('a dialog inside a frame can wait for a sibling click before dismissal', native, async t => {
  const {browser, gpu, errors, args} = await frameBrowser(t);
  const [page, sibling] = await Promise.all([browser.newPage(), browser.newPage()]);
  const original = await gpu();
  await sibling.setContent('<button onclick="this.textContent=\'clicked\'">click</button>');
  const opening = page.waitForEvent('dialog');
  const rendering = page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => {
    alert('wait');
    resolve('done');
  })));
  const dialog = await opening;
  try {
    await sibling.getByRole('button').click({timeout: 3000});
    assert.equal(await sibling.textContent('button'), 'clicked');
  } finally {
    await dialog.dismiss();
    await rendering;
  }
  assert.deepEqual(errors, []);
  assert.equal(await gpu(), original);
  assert.ok(!args.includes('--enable-begin-frame-control'));
});

// @provenance verification: examples
// @provenance rule: rule_mw_render_callbacks
test('a slow animation frame cannot crash the GPU when a sibling requests a frame', native, async t => {
  const {browser, gpu, errors, args} = await frameBrowser(t, {MW_LAZY_PAINT: '1'});
  assert.ok(args.includes('--enable-begin-frame-control'));
  const [slow, sibling] = await Promise.all([browser.newPage(), browser.newPage()]);
  const original = await gpu();
  const entered = slow.waitForEvent('console', m => m.text() === 'frame started');
  const rendering = slow.evaluate(() => new Promise(resolve => requestAnimationFrame(() => {
    console.log('frame started');
    const end = performance.now() + 900;
    while (performance.now() < end) document.body.offsetWidth;
    resolve('done');
  })));
  await entered;
  const callback = sibling.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve('ready'))));
  assert.deepEqual(await Promise.all([rendering, callback]), ['done', 'ready']);
  assert.deepEqual(errors, []);
  assert.equal(await gpu(), original);
});

test('a GPU process exit is recorded even when the Chromium browser survives', native, async t => {
  const dir = await mkdtemp(resolve('mw-events-'));
  const path = dir + '/events';
  const server = await chromium.launchServer();
  const stop = browserLifetime(server, path);
  t.after(async () => {
    await stop('shutdown');
    await rm(dir, { recursive: true, force: true });
  });
  const browser = await chromium.connect(server.wsEndpoint());
  const page = await browser.newPage();
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  const gpu = processInfo.find(p => p.type === 'GPU');
  assert.ok(gpu?.id > 1);
  const lines = createInterface({ input: server.process().stderr });
  t.after(() => lines.close());
  process.kill(gpu.id, 'SIGKILL');
  for await (const line of lines) {
    if (line.includes('GPU process exited unexpectedly')) break;
  }
  assert.equal(await page.evaluate(() => 42), 42);
  const events = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e => e.event === 'gpu-exit' && e.code === 9), JSON.stringify(events));
  assert.ok(!events.some(e => e.event === 'exit'));
});

test('browser diagnostics distinguish an unexpected exit from a last-client shutdown', {timeout:15000}, async t => {
  const cwd = await mkdtemp(resolve('mw-packed-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = cwd + '/lifecycle';
  const previous = process.env.MW_BROWSER_EVENTS;
  process.env.MW_BROWSER_EVENTS = path;
  t.after(() => {
    if (previous === undefined) delete process.env.MW_BROWSER_EVENTS;
    else process.env.MW_BROWSER_EVENTS = previous;
  });
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  for (const key of ['crash', 'release']) {
    const {port1, port2} = new MessageChannel();
    t.after(() => port1.close());
    const ready = once(port1,'message');
    await supervisor.serve({key, options:{}, port:port2});
    assert.ok((await ready)[0].endpoint);
    const {server} = await supervisor.roots.get(key).ready;
    const child = server.process();
    const closed = once(server, 'close');
    if (key === 'crash') {
      child.stderr.emit('data', Buffer.from(
        '[123:ERROR:content/gpu/gpu_child_thread.cc:69] Mojo error in GPU process: Received bad user message: Got overlapping IssueExternalBeginFrame secret\n' +
        '[123:ERROR:CONSOLE:1] Mojo error in GPU process: Received bad user message: Got overlapping IssueExternalBeginFrame secret\n' +
        '[123:ERROR:content/browser/gpu/gpu_process_host.cc:1029] GPU process launch failed: error_code=-12 secret\n' +
        '[123:ERROR:content/browser/gpu/gpu_process_host.cc:631] GPU process failed to initialize. secret\n' +
        '[123:WARNING:content/browser/gpu/gpu_process_host.cc:1057] Reinitialized the GPU process after a crash. secret\n' +
        '[123:ERROR:CONSOLE:1] GPU process exited unexpectedly: exit_code=99 secret\n'));
      child.stderr.emit('data', Buffer.from('secret\n[123:FATAL:content/browser/file.cc:22] secret\nReceived sig'));
      child.stderr.emit('data', Buffer.from('nal 6\nmw-cdp-shim: relay exited: secret\n'));
      child.kill('SIGKILL');
    } else port1.postMessage('close');
    await closed;
  }
  const log = await readFile(path, 'utf8');
  assert.doesNotMatch(log, /secret/);
  const rows = log.trim().split('\n').map(JSON.parse);
  assert.ok(rows.every(r=>Number.isInteger(r.at) && r.pid > 0));
  assert.ok(rows.some(r=>r.event==='fatal' && r.source==='file.cc' && r.line===22));
  assert.deepEqual(rows.filter(r => r.event.startsWith('gpu-')).map(r => [r.event, r.code]), [
    ['gpu-frame-overlap', undefined],
    ['gpu-launch-failed', -12], ['gpu-init-failed', undefined], ['gpu-restarted', undefined],
  ]);
  assert.ok(rows.some(r=>r.event==='chrome-signal' && r.signal===6));
  assert.ok(rows.some(r=>r.event==='relay-error'));
  assert.deepEqual(rows.filter(r=>r.event==='exit').map(r=>[r.reason,r.signal]), [
    ['unexpected','SIGKILL'], ['last-client','SIGKILL'],
  ]);
});

test('an abandoned launch cannot retire a root with a second waiter', { timeout: 15000 }, async t => {
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const first = new MessageChannel();
  const second = new MessageChannel();
  t.after(() => second.port1.close());
  const ready = once(second.port1, 'message');
  const pending = supervisor.serve({ key: 'shared', port: first.port2, options: {} });
  const other = supervisor.serve({ key: 'shared', port: second.port2, options: {} });
  first.port1.close();
  await Promise.all([pending, other]);
  const [{ endpoint }] = await ready;
  assert.equal(supervisor.roots.size, 1);
  const client = await chromium.connect(endpoint);
  t.after(() => client.close());
  assert.equal(await (await client.newPage()).evaluate(() => 42), 42);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pool_flight
test('a shared gateway survives client release until the last owner leaves', { timeout: 15000 }, async t => {
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  async function lease() {
    const { port1, port2 } = new MessageChannel();
    t.after(() => port1.close());
    const ready = once(port1, 'message');
    await supervisor.serve({ key: 'shared', port: port2, options: {} });
    return { port: port1, endpoint: (await ready)[0].endpoint };
  }
  const [first, second] = await Promise.all([lease(), lease()]);
  assert.equal(first.endpoint, second.endpoint);
  const client = await chromium.connect(second.endpoint);
  t.after(() => client.close());
  const page = await client.newPage();
  const released = once(first.port, 'message');
  first.port.postMessage('close');
  await released;
  assert.equal(supervisor.roots.size, 1);
  assert.equal(await page.evaluate(() => 6 * 7), 42);
  const closed = once(client, 'disconnected');
  second.port.close();
  await closed;
  assert.equal(supervisor.roots.size, 0);
});

test('internal packed contexts do not inherit the first slot baseURL', async () => {
  const configs = [];
  const browser = protect({
    contexts: () => [],
    async newContext(config) {
      configs.push(config);
      return Object.assign(new EventEmitter(), { async addCookies() {}, async close() {} });
    },
  });
  await active.run({ project: { use: options } }, async () => {
    for (const trace of [false, true]) await packedContext(browser, { ...options, locale: 'en' }, origin, trace);
  });
  assert.deepEqual(configs.map(config => config.baseURL), [undefined, undefined]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
test('the supervisor evicts a retiring root before waiting for Chromium', async (t) => {
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const { port1, port2 } = new MessageChannel();
  const ready = once(port1, 'message');
  await supervisor.serve({ key: 'shared', port: port2, options: {} });
  assert.ok((await ready)[0].endpoint);
  assert.equal(supervisor.roots.size, 1);
  const observed = new Promise(resolve => port2.once('message', () => resolve(supervisor.roots.size)));
  const done = once(port1, 'message');
  port1.postMessage('close');
  await done;
  port1.close();
  assert.equal(await observed, 0);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
test('a stale pooled gateway is retired before the next context starts', { timeout: 15000 }, async (t) => {
  const stale = createServer().listen(0, '127.0.0.1');
  stale.on('upgrade', (_, socket) => socket.destroy());
  await once(stale, 'listening');
  t.after(() => stale.close());
  const supervisor = new Supervisor();
  t.after(() => supervisor.close());
  const client = new URL('../src/client.ts', import.meta.url);
  const worker = new Worker(`
    const assert = require('node:assert/strict');
    Promise.all([import('${client}'), import('${new URL('../src/dsl.ts', import.meta.url)}')])
      .then(([{pool}, {active}]) => active.run({parallelIndex:0, project:{}}, async () => {
        await assert.rejects(pool.get(), /invalid launch configuration/);
        assert.equal(pool.pending.size, 0);
        for (let i = 0; i < 2; i++) {
          const [browser, other] = await Promise.all([pool.get(), pool.get()]);
          assert.equal(browser, other);
          const context = await browser.newContext();
          await context.close();
          await browser.close();
        }
        await pool.close();
        assert.equal(pool.retiring.size, 0);
        require('node:worker_threads').parentPort.postMessage('complete');
      }));`, { eval: true });
  t.after(() => worker.terminate());
  let launches = 0;
  let retired = 0;
  let complete = false;
  worker.on('message', message => {
    if (message === 'complete') {
      complete = true;
      return;
    }
    const { port } = message.launch;
    launches++;
    if (launches === 1) {
      port.postMessage({ error: Error('invalid launch configuration') });
      return;
    }
    port.once('message', () => retired++);
    if (launches === 3) {
      port.once('message', () => port.close());
      port.postMessage({ endpoint: 'ws://127.0.0.1:' + stale.address().port });
      return;
    }
    void supervisor.serve(message.launch);
  });
  assert.deepEqual(await once(worker, 'exit'), [0]);
  assert.ok(complete);
  assert.equal(launches, 4);
  assert.equal(retired, 3);
});

test('profile requires the headless CBOR shim', async (t) => {
  const { MW_CDP_SHIM, MW_PIPE_FORMAT } = process.env;
  t.after(() => {
    for (const [k, v] of Object.entries({ MW_CDP_SHIM, MW_PIPE_FORMAT }))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  delete process.env.MW_CDP_SHIM;
  await assert.rejects(launchProfile({}, ''), /CBOR shim/);
  process.env.MW_CDP_SHIM = MW_CDP_SHIM ?? '/missing';
  await assert.rejects(launchProfile({ headless: false }, ''), /CBOR shim/);
  process.env.MW_PIPE_FORMAT = 'json';
  await assert.rejects(
    launchProfile({}, '').then(async (p) => {
      await p.close();
    }),
    /CBOR shim/,
  );
});

test('a closed persistent profile is replaced on the same browser', native, async (t) => {
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true });
  pool.profiles.set(browser, {});
  t.after(() => beforeClose.get(browser)?.());
  const first = await packedContext(browser, options, origin);
  const page = await first.newPage();
  await beforeClose.get(browser)();
  assert.ok(page.isClosed());
  const next = await packedContext(browser, options, origin);
  assert.equal(await (await next.newPage()).evaluate(() => 42), 42);
  await next.close();
});

test('reset failure evicts even before a delayed close event', async () => {
  const contexts = [];
  const browser = {
    async newContext() {
      const context = Object.assign(new EventEmitter(), {
        async addCookies() {},
        async close() {},
        async newPage() {
          return { async close() {} };
        },
        async newCDPSession() {
          return {
            async send() {
              if (context === contexts[0]) throw Error('reset failure');
            },
          };
        },
      });
      contexts.push(context);
      return context;
    },
  };
  const acquire = () => packedContext(browser, { ...options, locale: 'en' }, origin);
  await assert.rejects((await acquire()).close(), /reset failure/);
  const second = await acquire();
  assert.equal(contexts.length, 2);
  contexts[0].emit('close');
  await second.close();
  await (await acquire()).close();
  assert.equal(contexts.length, 2);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
test('unknown frames fail closed during popup setup and recover after guard failure', async () => {
  const targetInfo = { browserContextId: 'packed', targetId: 'parent' };
  const popup = { ...targetInfo, targetId: 'popup', openerId: 'parent' };
  const session = Object.assign(new EventEmitter(), {
    async send(method) {
      if (method === 'Target.getTargetInfo') throw Error('no frame target');
      if (method === 'Target.getTargets') return { targetInfos: [targetInfo, popup] };
      if (method.startsWith('Fetch.')) session.emit('decision', method);
    },
  });
  let fail = false;
  const browser = {
    async newBrowserCDPSession() { return session; },
    async newContext() {
      return Object.assign(new EventEmitter(), {
        browser: () => browser,
        async addCookies() {},
        async newPage() {
          return Object.assign(new EventEmitter(), { isClosed: () => false, async close() {} });
        },
        async newCDPSession() {
          return Object.assign(new EventEmitter(), {
            async send(method) {
              if (method === 'Target.getTargetInfo') return { targetInfo: fail ? popup : targetInfo };
              if (method === 'Page.enable' && fail) throw Error('closed during enable');
              if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'parent' } } };
            },
          });
        },
      });
    },
  };
  const context = await packedContext(browser, { ...options, locale: 'en' }, origin);
  await context.newPage();
  async function check() {
    const result = once(session, 'decision');
    session.emit('Fetch.requestPaused', { frameId: 'child', request: { url: 'https://outside.test' } });
    assert.deepEqual(await result, ['Fetch.failRequest']);
  }
  await check();
  fail = true;
  await assert.rejects(context.newPage(), /closed during enable/);
  await check();
  await context.close();
});

const bundle = `document.body.textContent = 'loaded';`;
function diagnostics(cwd, { debugAPI, traceV8 }) {
  return {
    ...(debugAPI && { DEBUG: 'pw:api' }),
    ...(traceV8 && { MW_V8_TRACE: cwd + '/v8-trace' }),
  };
}
async function run(t, source, workers = 1, flags = [], { isolated = false, expected = workers, unexpected = 0, ...debug } = {}) {
  const blocked = [];
  const barrier = [];
  const server = createServer((req, res) => {
    if (req.url === '/bundle.js')
      return res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'public,max-age=600,immutable' }).end(bundle);
    if (req.url === '/app')
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<body><script src="/bundle.js"></script>');
    if (req.url === '/blocked') blocked.push(req.url);
    if (req.url === '/hang') return;
    if (req.url === '/busy') return res.writeHead(429).end();
    if (req.url === '/barrier') {
      barrier.push(res);
      if (barrier.length === 2) for (const r of barrier) r.end();
      return;
    }
    if (req.url === '/private')
      return res
        .writeHead(200, { 'cache-control': 'private,max-age=3600' })
        .end(req.headers.cookie + ':' + req.headers['x-test']);
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(req.url === '/slow' ? '<img src="/hang">' : '<iframe srcdoc="ok"></iframe>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const cwd = await mkdtemp(resolve('mw-packed-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manifest = cwd + '/manifest';
  if (isolated) await writeFile(manifest, `${createHash('sha256').update(bundle).digest('hex')}  bundle.js\n`);
  await writeFile(
    cwd + '/case.spec.ts',
    `import {test} from '@playwright/test';import assert from 'node:assert/strict';const baseURL='${baseURL}';test.use({baseURL});${source}`,
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      resolve('src/runner.ts'),
      ...(isolated ? [] : ['--pack-renderers']),
      ...flags,
      '--renderer-limit=2',
      '--roots=1',
      `--workers=${workers}`,
      '--fully-parallel',
      '--timeout=10000',
      '--reporter=json',
      'case.spec.ts',
    ],
    {
      cwd,
      timeout: 35000,
      env: {
        ...process.env,
        ...diagnostics(cwd, debug),
        ...(isolated && { MW_ASSET_MANIFEST: manifest, MW_ASSET_PROXY: process.env.MW_PACKED_PROXY }),
        MW_SUT_ORIGIN: baseURL,
        TMPDIR: cwd,
        MILLWRIGHT_SCHED_TRACE: cwd + '/commands',
        MW_RESULT: cwd + '/result',
      },
    },
  ).catch((e) => {
    if (unexpected && e.code === 1) return e;
    throw Error(e.stdout + e.stderr);
  });
  assert.deepEqual(blocked, []);
  const report = read(stdout);
  assert.equal(report.stats.unexpected, unexpected);
  assert.equal(report.stats.expected, expected);
  return { ...report, cwd };
}

// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('packed URL assertions follow the public origin and leave context internals blocked', native, async t => {
  await run(t, `
    import {expect} from '@playwright/test';
    test.use({baseURL:baseURL+'/folder/'});
    test('url', async ({page}) => {
      await page.goto('start');
      assert.throws(()=>page.context()._options, /Unsupported packed context/);
      await expect(page).toHaveURL(/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/folder\\/start$/);
      await expect(page).toHaveURL('START',{ignoreCase:true});
      await expect(page).not.toHaveURL(/START$/i,{ignoreCase:false});
      await assert.rejects(expect(page).not.toHaveURL(/start$/,{timeout:100}),/toHaveURL/);
      const changed = expect(page).toHaveURL(url=>url.origin===baseURL && url.hash==='#ready');
      await page.evaluate(()=>location.hash='ready');
      await changed;
      await expect(page).not.toHaveURL(/missing/);
      await expect(page).toHaveURL(baseURL+'/folder/start#ready');
      await assert.rejects(expect(page, 'wrong destination').toHaveURL('missing',{timeout:100}), error=>{
        assert.ok(error.message.includes('wrong destination'));
        assert.ok(error.message.includes('missing'));
        assert.ok(error.message.includes(page.url()));
        return true;
      });
    });`);
});

// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('packed URL text and regex match before a subresource finishes', native, async t => {
  await run(t, `
    import {expect} from '@playwright/test';
    test('commit', async ({page}) => {
      await page.goto('/slow',{waitUntil:'domcontentloaded'});
      await expect(page).toHaveURL('/slow',{timeout:500});
      await expect(page).toHaveURL(/slow$/,{timeout:500});
      await expect(page).not.toHaveURL('http://[::1',{timeout:500});
      assert.equal(await page.evaluate(()=>document.readyState),'interactive');
    });`);
});

// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('packed URL predicates receive the case-folded visible URL when requested', native, async t => {
  await run(t, `
    import {expect} from '@playwright/test';
    test('case', async ({page}) => {
      await page.goto('/Mixed');
      await expect(page).toHaveURL(url=>url.href===baseURL+'/mixed',{ignoreCase:true,timeout:500});
    });`);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
test('closing a custom packed browser awaits persistent profile cleanup', native, async t => {
  await run(t, `
    import {readdirSync} from 'node:fs';
    import {tmpdir} from 'node:os';
    test.use({browser: async ({browser, playwright}, use) => {
      assert.ok(browser.isConnected());
      const custom = await playwright.chromium.launch();
      try { await use(custom); } finally { await custom.close(); }
    }});
    test('close', async ({page, browser}) => {
      const profiles = () => readdirSync(tmpdir()).filter(name => name.startsWith('mw-cache-'));
      assert.equal(profiles().length, 1);
      await browser.close();
      assert.ok(page.isClosed());
      assert.deepEqual(profiles(), []);
    });`);
});

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
test('mixed test ID attributes share one packed profile', native, async t => {
  await run(t, `
    import {readdirSync} from 'node:fs';
    for (const name of ['one', 'two']) {
      const scoped = test.extend({testIdAttribute: 'data-' + name});
      scoped(name, async ({page}) => {
        await page.setContent('<i data-one="x">one</i><i data-two="x">two</i>');
        const channel = new BroadcastChannel('packed-ready');
        try {
          await new Promise(resolve => {
            channel.onmessage = () => { channel.postMessage('ack'); resolve(); };
            channel.postMessage('ready');
          });
        } finally { channel.close(); }
        assert.deepEqual(await page.getByTestId('x').allTextContents(), [name]);
        assert.equal(readdirSync(process.env.TMPDIR).filter(n=>n.startsWith('mw-cache-')).length, 1);
      });
    }`, 2);
});

test('equivalent explicit defaults reuse the packed profile regardless of key order', native, async t => {
  await run(t, `
    import {readdirSync} from 'node:fs';
    for (const contextOptions of [{}, {locale:'en-US', viewport:{height:720,width:1280}}]) {
      test.describe(JSON.stringify(contextOptions), () => {
        test.use({contextOptions});
        test('profile', async ({page}) => {
          await page.goto('/barrier');
          assert.equal(readdirSync(process.env.TMPDIR).filter(n=>n.startsWith('mw-cache-')).length, 1);
        });
      });
    }`, 2);
});

test('overlapping packed navigations can share an active browser trace', native, async t => {
  const report = await run(t, `
    for (const name of ['a', 'b']) test(name, async ({page}) => {
      await page.goto('/barrier');
    });`, 2, [], {traceV8:true});
  assert.equal(report.peakOverlap, 2);
  assert.ok(JSON.parse(await readFile(report.cwd + '/v8-trace', 'utf8')).cbor);
});

test('custom packed launches retain the caller’s browser options', native, async t => {
  const { results } = await run(t, `
    test.use({browser: async ({browser, playwright}, use) => {
      assert.ok(browser.isConnected());
      const custom = await playwright.chromium.launch({channel:'chromium-headless-shell'});
      try { await use(custom); } finally { await custom.close(); }
    }});
    test('incompatible', async ({page}) => { await page.close(); });`, 1, [], {expected:0, unexpected:1});
  assert.match(results[0].error.message, /Packed profiles require the CBOR shim/);
});

test('closing a packed worker closes only its own pages', native, async t => {
  await run(t, `
    import {writeFileSync,existsSync} from 'node:fs';
    import {expect} from '@playwright/test';
    test('keep', async ({browser,page}) => {
      await page.setContent('<h1>survives</h1>');
      writeFileSync('ready','');
      await expect.poll(()=>existsSync('closed')).toBe(true);
      assert.ok(browser.isConnected());
      assert.equal(await page.textContent('h1'),'survives');
    });
    test('release', async ({browser,page}) => {
      await expect.poll(()=>existsSync('ready')).toBe(true);
      await browser.close();
      writeFileSync('closed','');
      assert.ok(!browser.isConnected());
      assert.ok(page.isClosed());
    });`, 2);
});

for (const isolated of [true, false]) {
  test(`plugin context inherits baseURL for ${isolated ? 'isolated' : 'packed'} API requests`, native, async (t) => {
    await run(t, `test('login', async ({browser}) => {
    const context = await browser.newContext({storageState: undefined});
    try {
      const response = await context.request.post('/login');
      assert.equal(response.url(), baseURL + '/login');
      assert.equal(response.status(), 200);
    } finally {
      await context.close();
    }
  });`, 1, [], { isolated });
  });
}

// @provenance verification: examples
// @provenance rule: rule_mw_webdriver_cache
test('isolated manifest scripts execute on the real origin after cache warmup', native, async (t) => {
  const { cwd } = await run(t, `
    for (const name of ['cold', 'warm']) test(name, async ({page}) => {
      const responses = [];
      page.on('response', r => responses.push(r.status()));
      await page.goto('/app');
      assert.deepEqual(responses, [200, 200]);
      assert.equal(await page.textContent('body'), 'loaded');
    });`, 1, [], { isolated: true, expected: 2 });
  assert.ok(JSON.parse(await readFile(cwd + '/result.stats', 'utf8')).bytes_saved > 0);
});

// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('shared handles and event sources never return the underlying context', native, async (t) => {
  await run(
    t,
    `test('handles',async({page,context})=>{
    for(const key of ['request','clock'])assert.throws(()=>page[key],/packed/i);
    function check(p){
      assert.ok(p.context()===context);
      assert.throws(()=>p.context().newCDPSession(p),/packed/i);
      assert.deepEqual(p.context().pages(),[page]);
    }
    const load=page.waitForEvent('load');
    const request=page.waitForEvent('request');
    const response=await page.goto('/');
    check(await load);
    check(response.frame().page());
    check((await request).frame().page());
    check(response.request().frame().page());
    check(page.frameLocator('iframe').locator('body').page());
    check(page.locator('iframe').contentFrame().owner().page());
    check(page.locator('iframe').contentFrame().locator('body').page());
    check((await page.locator('body').all())[0].page());
    check((await (await page.$('body')).ownerFrame()).page());
    check((await (await page.locator('iframe').elementHandle()).contentFrame()).page());
    check((await (await page.frames()[1].frameElement()).ownerFrame()).page());
    check((await page.requests())[0].frame().page());
    const msg=page.waitForEvent('console');
    await page.evaluate(()=>console.log('hello'));
    check((await msg).page());
    check((await page.consoleMessages()).at(-1).page());
    await page.exposeBinding('verify',source=>{
      assert.ok(source.context===context);
      check(source.page);check(source.frame.page());
    });
    await page.evaluate(()=>window.verify());
    await page.route('**/probe',(route,req)=>{
      check(route.request().frame().page());check(req.frame().page());
      return route.fulfill({body:'ok'});
    });
    const probe=page.waitForResponse(r=>{check(r.frame().page());return r.url().endsWith('/probe')});
    assert.equal(await page.evaluate(()=>fetch('/probe').then(r=>r.text())),'ok');
    check((await probe).frame().page());
    check((await page.reload()).frame().page());
  });`,
  );
});
// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('frame traversal, fluent page methods and popup callbacks stay scoped', native, async (t) => {
  await run(
    t,
    `test('handles',async({page,context})=>{
 const navigated=page.waitForEvent('framenavigated');
 const attached=Promise.withResolvers();
 page.once('frameattached',f=>attached.resolve(f));
 await page.goto('/');
 const event=Promise.withResolvers();
 const fluent=page.once('popup',p=>event.resolve(p));
 const popup=page.waitForEvent('popup',{predicate:p=>{assert.ok(p.context()===context);return true}});
 await page.evaluate(()=>{window.open('about:blank')});const child=await popup;
 assert.ok(await event.promise===child);
 const frame=page.mainFrame();
 for(const p of [child,await child.opener(),(await navigated).page(),(await attached.promise).page(),frame.valueOf().page(),frame.locator('body').first().page(),frame.page(),page.frames()[0].page(),frame.childFrames()[0].parentFrame().page(),fluent]){
 assert.ok(p.context()===context);for(const key of ['newCDPSession','addInitScript','browser'])assert.throws(()=>p.context()[key],/packed/i);
 }
 assert.equal(await page.opener(),null);assert.equal(frame.parentFrame(),null);
 assert.equal(context.pages().length,2);
 await assert.rejects(child.goto(baseURL.replace('127.0.0.1','localhost')+'/blocked'));
 const allowed=page.waitForEvent('popup');await page.evaluate(()=>{window.open('/allowed')});
 assert.equal(await (await allowed).locator('iframe').count(),1);
 });`,
  );
});
test('immediate popup frames cannot race the origin guard', native, async (t) => {
  await run(
    t,
    `test('frames',async({page})=>{
      await page.goto('/');
      await page.evaluate(url=>{
        const w=window.open('about:blank');
        return Promise.all(['src','srcdoc'].map(key=>new Promise(resolve=>{
          const frame=w.document.createElement('iframe');
          frame.onload=frame.onerror=()=>resolve();
          frame[key]=key==='src'?url:"<img src='"+url+"'>";
          w.document.body.append(frame);
        })));
      },baseURL+'/blocked');
    });`,
  );
});
test('blank popup subresources cannot race the origin guard', native, async (t) => {
  await run(
    t,
    `test('subresources',async({page})=>{
    await page.goto('/');
    const results=await page.evaluate(url=>{
      const w=window.open('about:blank');
      const fetch=w.fetch(url,{mode:'no-cors'}).then(()=>true,()=>false);
      const image=new Promise(resolve=>{
        const img=w.document.createElement('img');
        img.onload=()=>resolve(true);img.onerror=()=>resolve(false);
        w.document.body.append(img);img.src=url;
      });
      return Promise.all([fetch,image]);
    },baseURL+'/blocked');
    assert.deepEqual(results,[false,false]);
  });`,
  );
});
test('noopener links, child frames and immediately closed popups', native, async (t) => {
  await run(
    t,
    `test('children',async({page})=>{
    await page.goto('/');
    await page.evaluate(()=>document.querySelector('iframe').removeAttribute('srcdoc'));
    await page.evaluate(()=>document.querySelector('iframe').src='/allowed');
    await page.frameLocator('iframe').locator('iframe').waitFor({state:'attached'});
    await page.evaluate(()=>document.body.innerHTML='<a href="/allowed" target="_blank">open</a>');
    const child=page.waitForEvent('popup');
    await page.getByText('open').click();
    await (await child).locator('iframe').waitFor({state:'attached'});
    const second=page.waitForEvent('popup');
    await page.evaluate(()=>{window.open('/allowed','_blank','noopener')});
    await (await second).locator('iframe').waitFor({state:'attached'});
    page.on('popup',()=>{});
    await page.evaluate(()=>window.open('about:blank').close());
    await page.reload();
  });`,
  );
});
test('ordinary pooled contexts retain network access', native, async (t) => {
  const server = createServer((_, res) => res.end('ordinary')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const packed = await packedContext(browser, { ...options, locale: 'en' }, origin);
  const page = await packed.newPage();
  assert.ok(page.mainFrame().page() === page);
  assert.equal(packed.pages().length, 1);
  const ordinary = await browser.newPage();
  const response = await ordinary.goto(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await response.text(), 'ordinary');
  await packed.close();
});
// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('property maps preserve packed element ownership', native, async (t) => {
  await run(
    t,
    `test('properties',async({page,context})=>{
      await page.goto('/');
      await page.evaluate(()=>{
        const body=document.body;
        Object.defineProperty(body,'parentElement',{enumerable:true,value:body.parentElement});
      });
      const props=await (await page.$('body')).getProperties();
      const object=await page.evaluateHandle(()=>({el:document.body}));
      const elements=[props.get('parentElement'),(await object.getProperties()).get('el')];
      for(const element of elements){
        const owner=(await element.asElement().ownerFrame()).page().context();
        assert.ok(owner===context);
        assert.deepEqual(owner.pages(),[page]);
        assert.deepEqual(await owner.cookies(),[]);
        assert.throws(()=>owner.browser(),/packed/i);
      }
    });`,
  );
});
// @provenance verification: examples
// @provenance rule: rule_mw_packed_facade
test('shared routes reject fetch and HAR updates', native, async (t) => {
  await run(
    t,
    `test('routes',async({page})=>{
      await page.goto('/');
      await page.route('**/probe',async route=>{
        await assert.rejects(async()=>route.fetch({url:baseURL+'/blocked'}),/packed/i);
        await route.fulfill({body:'scoped'});
      });
      assert.equal(await page.evaluate(()=>fetch('/probe').then(r=>r.text())),'scoped');
      await assert.rejects(async()=>page.routeFromHAR('shared.har',{update:true}),/packed/i);
    });`,
  );
});
test('dedicated routes retain fetch', native, async (t) => {
  await run(
    t,
    `test.use({trace:'on'});
    test('routes',async({page})=>{
      await page.goto('/');
      await page.route('**/probe',async route=>{
        const response=await route.fetch({url:baseURL+'/busy'});
        await route.fulfill({response});
      });
      assert.equal(await page.evaluate(()=>fetch('/probe').then(r=>r.status)),429);
    });`,
  );
});
test('popup first request cannot reach an outside origin', native, async (t) => {
  await run(
    t,
    `test('blocked',async({page})=>{await page.goto('/');const popup=page.waitForEvent('popup');await page.evaluate(url=>{window.open(url)},baseURL+'/blocked');await (await popup).waitForLoadState();});`,
  );
});
// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('packed failure artifacts capture the failing page when a sibling opened last', native, async t => {
  const {results} = await run(t, `
    import {existsSync, writeFileSync} from 'node:fs';
    import {expect} from '@playwright/test';
    test.use({permissions:['clipboard-read']});
    test('failed', async ({page}) => {
      await page.setContent('<h1>own failure content</h1>');
      writeFileSync('opened','');
      await expect.poll(()=>existsSync('ready')).toBe(true);
      throw Error('intentional failure');
    });
    test('sibling', async ({context}) => {
      await expect.poll(()=>existsSync('opened')).toBe(true);
      const page = await context.newPage();
      await page.setContent('<h1>private sibling content</h1>');
      writeFileSync('ready','');
      await expect.poll(()=>existsSync('finished')).toBe(true);
      assert.equal(await page.textContent('h1'),'private sibling content');
    });
    test('next', async ({}) => {writeFileSync('finished','')});
  `, 2, [], {expected:2, unexpected:1});
  const failed = results.find(r=>r.title==='failed');
  assert.match(failed.errors[0].message,/intentional failure/);
  const context = failed.attachments.find(a=>a.name==='error-context');
  assert.ok(context);
  const markdown = await readFile(context.path,'utf8');
  assert.doesNotMatch(markdown, /private sibling content/);
  assert.match(markdown.split('# Page snapshot').at(-1), /own failure content/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('packed pages closed before an assertion still supply their failure snapshot', native, async t => {
  const { results } = await run(t, `
    test('early close', async ({page}) => {
      await page.setContent('<h1>before explicit close</h1>');
      await page.close();
      throw Error('later assertion');
    });`, 1, [], { expected: 0, unexpected: 1 });
  const failed = results[0];
  assert.match(failed.errors[0].message, /later assertion/);
  const context = failed.attachments.find(a => a.name === 'error-context');
  assert.ok(context);
  const markdown = await readFile(context.path, 'utf8');
  assert.match(markdown.split('# Page snapshot').at(-1), /before explicit close/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('a packed failure snapshot prefers the live page over a closed page', native, async t => {
  const { results } = await run(t, `
    test('live page', async ({page,context}) => {
      await page.setContent('<h1>previous screen</h1>');
      await page.close();
      const current = await context.newPage();
      await current.setContent('<h1>current screen</h1>');
      throw Error('assertion on current screen');
    });`, 1, [], { expected: 0, unexpected: 1 });
  const context = results[0].attachments.find(a => a.name === 'error-context');
  const snapshot = (await readFile(context.path, 'utf8')).split('# Page snapshot').at(-1);
  assert.match(snapshot, /current screen/);
  assert.doesNotMatch(snapshot, /previous screen/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('shared packed pages use the owning test’s action and navigation limits', native, async t => {
  await run(t, `
    test.use({permissions:['clipboard-read']});
    for (const ms of [101,207]) {
      const scoped = test.extend({
        actionTimeout: async ({},use) => use(ms),
        navigationTimeout: async ({},use) => use(ms+1),
      });
      scoped('timeout '+ms, async ({page,context}) => {
        await Promise.all([page, await context.newPage()].map(async p => {
          await assert.rejects(p.waitForSelector('#absent'), new RegExp('Timeout '+ms+'ms exceeded'));
          await assert.rejects(p.waitForURL('/never'), new RegExp('Timeout '+(ms+1)+'ms exceeded'));
        }));
      });
    }
  `, 2);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('passing packed teardown skips snapshots unless the user closes a page early', native, async t => {
  const { results } = await run(t, `
    test.use({permissions:['clipboard-read']});
    test('automatic', async ({page}) => { await page.setContent('<h1>automatic</h1>'); });
    test('explicit', async ({page}) => { await page.setContent('<h1>explicit</h1>'); await page.close(); });
  `, 1, [], { expected: 2, debugAPI: true });
  const logs = results.map(r => r.stderr.map(entry => entry.text).join(''));
  assert.match(logs[0], /setContent/);
  assert.doesNotMatch(logs[0], /ariaSnapshot/);
  assert.match(logs[1], /ariaSnapshot/);
});

test('concurrent packed traces each attach a real zip, including early close', native, async (t) => {
  const { results } = await run(
    t,
    `test.use({trace:'on'});
    for(const i of [0,1])test('trace '+i,async({page,context})=>{
      assert.ok(page.clock);assert.ok(page.request);
      await page.goto('/');await page.evaluate(()=>fetch('/barrier'));
      if(i===0)await context.close();
    });`,
    2,
  );
  const paths = new Set();
  for (const result of results) {
    const trace = result.attachments.find((a) => a.name === 'trace');
    assert.equal(trace.contentType, 'application/zip');
    paths.add(trace.path);
    const data = await readFile(trace.path);
    assert.ok(data.length > 100);
    assert.equal(data.toString('ascii', 0, 2), 'PK');
    assert.ok(data.includes('trace.trace'));
  }
  assert.equal(paths.size, 2);
});
test('warmup uses HTML content type, not path, and forwards the timeout', async () => {
  const waits = [];
  const page = {
    async goto(path) {
      return {
        headers: () => ({
          'content-type': path.endsWith('html') ? 'text/html; charset=utf-8' : 'application/json',
        }),
      };
    },
    async waitForLoadState(...args) {
      waits.push(args);
    },
  };
  const pool = { remaining: 5 };
  for (const [path, waitUntil] of [
    ['/api/html', undefined],
    ['/html', 'load'],
    ['/data', 'load'],
    ['/html', 'commit'],
    ['/html', 'domcontentloaded'],
  ])
    await navigate(page, origin, pool, origin + path, { waitUntil, timeout: 177 });
  assert.deepEqual(waits, [
    ['load', { timeout: 177 }],
    ['load', { timeout: 177 }],
  ]);
});
test('warmup honors domcontentloaded and explicit load timeout', native, async (t) => {
  await run(
    t,
    `test('hung',async({page})=>{page.setDefaultTimeout(1500);await page.goto('/slow',{waitUntil:'domcontentloaded',timeout:3000});assert.equal(await page.evaluate(()=>document.readyState),'interactive');await assert.rejects(page.goto('/slow',{waitUntil:'load',timeout:500}),/Timeout/);});`,
  );
});
// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
test('concurrent persistent slots isolate cookie seeds, storage and private responses', native, async (t) => {
  const report = await run(
    t,
    `import {readdirSync} from 'node:fs';for(const i of [0,1])test.describe('slot '+i,()=>{
 test.use({extraHTTPHeaders:{'x-test':'shared'},storageState:{cookies:[{name:'slot',value:String(i),domain:'127.0.0.1',path:'/',expires:-1,secure:false,httpOnly:false,sameSite:'Lax'}],origins:[]}});
 test('private',async({page,context})=>{await page.goto('/');await page.evaluate(async n=>{localStorage.slot=n;await fetch('/barrier')},i);
 assert.equal(readdirSync(process.env.TMPDIR).filter(n=>n.startsWith('mw-cache-')).length,1);
 assert.deepEqual((await context.cookies()).map(c=>c.value),[String(i)]);assert.equal(context.pages().length,1);
 assert.deepEqual(await page.evaluate(async()=>[localStorage.slot,document.cookie,await fetch('/private').then(r=>r.text())]),[String(i),'slot='+i,'slot='+i+':shared']);});});`,
    2,
  );
  assert.equal(report.peakOverlap, 2);
});

test('adaptive proxy samples send deltas and shed on fast errors', native, async (t) => {
  const cwd = await mkdtemp(resolve('mw-stats-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let requests = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/__mw/stats');
    requests++;
    res.end(
      JSON.stringify({
        upstream_requests: requests * 10,
        status_429: 2,
        status_5xx: 3,
        upstream_errors: 4,
        upstream_ttfb_p95_ms: 100,
      }),
    );
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const source = `process.argv.push('runner','--adaptive');
 const {schedule,proxyTelemetry}=await import('./src/scheduler.ts');
 const done=Promise.withResolvers();let n=0;
  const sample=proxyTelemetry(async()=>'http://127.0.0.1:${server.address().port}');
  await schedule({workers:2,groups:[{key:'job'}],maxFailures:0},async()=>{await done.promise;return 0},async()=>{
    const data=await sample();
    if(++n===2)setImmediate(done.resolve);
    return data;
  });`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
    timeout: 6000,
    env: { ...process.env, MW_RESULT: cwd + '/result', MILLWRIGHT_SCHED_TRACE: cwd + '/commands' },
  });
  const lines = async (path) =>
    (await readFile(cwd + '/' + path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const commands = await lines('commands');
  const samples = commands.filter((c) => c.cmd === 'sample');
  assert.ok(commands.indexOf(samples[1]) < commands.findIndex((c) => c.cmd === 'complete'));
  assert.deepEqual(
    samples.map((s) => [s.status_429, s.status_5xx, s.upstream_errors, s.upstream_ttfb_p95_ms]),
    [
      [2, 3, 4, 100],
      [0, 0, 0, 100],
    ],
  );
  const [init, sample, second, stats] = await lines('result.aimd');
  assert.ok(stats.shed_events > 0);
  assert.equal(sample.target_workers, Math.max(1, Math.floor(init.target_workers / 2)));
  assert.equal(second.target_workers, sample.target_workers);
});

test('real packed proxy throttling reaches the adaptive coprocess', native, async (t) => {
  const { cwd } = await run(
    t,
    `import {expect} from '@playwright/test';
    import {readFileSync} from 'node:fs';
    test('busy',async({page})=>{
      await page.goto('/');
      assert.equal(await page.evaluate(()=>fetch('/busy').then(r=>r.status)),429);
      await expect.poll(()=>readFileSync(process.env.MILLWRIGHT_SCHED_TRACE,'utf8')).toContain('"status_429":1');
    });`,
    1,
    ['--adaptive'],
  );
  const curve = (await readFile(cwd + '/result.aimd', 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(curve.at(-1).shed_events > 0);
});
