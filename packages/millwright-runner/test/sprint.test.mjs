import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { setImmediate as tick } from 'node:timers/promises';
import { ActiveTest, active, step, stepContext } from '../src/dsl.ts';
import { Artifacts, Scope } from '../src/fixtures.ts';
import { observe, protect } from '../src/isolation.ts';
import { Zip } from '../src/zip.ts';
import { entries, read } from './read.mjs';

function project(t, body = '', config = '{}') {
  mkdirSync('evidence', { recursive: true });
  const dir = mkdtempSync(resolve('evidence/sprint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = (name) => resolve(dir, name);
  const write = (name, text) => writeFileSync(path(name), text);
  write('package.json', '{"type":"module"}');
  write('a.spec.ts', `import {test, expect} from '@playwright/test';\n${body || "test('a',()=>{})"}`);
  write('playwright.config.ts', `export default ${config}`);
  const args = [resolve('src/runner.ts'), '--reporter=json'];
  function run(...flags) {
    const p = spawnSync(process.execPath, [...args, ...flags], {
      cwd: dir,
      timeout: 15000,
      encoding: 'utf8',
      killSignal: 'SIGKILL',
      env: {
        ...process.env,
        MW_ASSET_PROXY: process.env.MW_PACKED_PROXY ?? '',
        MW_SUT_ORIGIN: 'https://example.com',
      },
    });
    assert.ok(p.stdout, p.stderr + String(p.error));
    return { ...read(p.stdout), code: p.status };
  }
  const info = new ActiveTest(
    { project: {}, file: path('a.spec.ts'), titlePath: [], outputDir: dir, attemptId: 1, retry: 0 },
    { rootDir: dir, reporter: [] },
    {},
    dir,
  );
  return { info, path, write, run, dir, args };
}
function context(tracing = {}) {
  const ctx = Object.assign(new EventEmitter(), { tracing, pages: () => [page], newPage: async () => page });
  const page = {
    context: () => ctx,
    close: async () => {},
    isClosed: () => false,
    locator: () => ({ ariaSnapshot: async () => 'button "Save"' }),
    screenshot: async () => Buffer.from('png'),
  };
  return { ctx, page };
}
// @provenance verifies: rule_mw_virtual_artifact_scoping
test('Zip.merge deduplicates resources and rejects malformed trace archives', (t) => {
  const p = project(t), merged = new Zip([]);
  merged.merge(new Zip([]).finish(), 0);
  const archive = (name = 'resources/data') => {
    const zip = new Zip([]);
    zip.text(name, 'payload');
    return zip.finish();
  };
  const bytes = archive();
  merged.merge(bytes, 1);
  merged.merge(bytes, 2);
  p.write('merged.zip', merged.finish());
  assert.deepEqual(entries(p.path('merged.zip')), new Map([['resources/data', Buffer.from('payload')]]));
  const reject = (buffer) => assert.throws(() => new Zip([]).merge(buffer, 0), {
    name: 'Error', message: /^Invalid trace (ZIP|entry|directory)$/,
  });
  reject(bytes.subarray(-22, -18));
  const central = bytes.readUInt32LE(bytes.length - 6);
  for (const [offset, value] of [[20, bytes.length], [42, 1], [10, 99], [30, bytes.length], [28, bytes.length]]) {
    const bad = Buffer.from(bytes);
    bad.writeUInt16LE(value, central + offset);
    reject(bad);
  }
  for (const name of ['resources/../../etc/passwd', '/absolute', 'resources\\file']) reject(archive(name));
});
// @provenance verifies: rule_mw_virtual_artifact_scoping
test('trace contains two contexts, linked locator and concurrent file/body attachments', (t) => {
  const p = project(
    t,
    `test.use({trace:'on'});test('zip',async({browser,page},info)=>{
    const peer=await browser.newPage();await peer.setContent('peer');
    await page.setContent('<button>Save</button>');await page.getByText('Save').click();
    await Promise.all([info.attach('file',{path:'data'}),info.attach('inline',{body:'hello'})]);await peer.close()})`,
  );
  p.write('data', Buffer.from([255, 0, 1]));
  const r = p.run();
  assert.equal(r.code, 0, JSON.stringify(r.results));
  const files = entries(p.path('test-results/a-zip/trace.zip'));
  const lines = (name) => files.get(name).toString().trim().split('\n').map(JSON.parse);
  const events = lines('test.trace');
  for (const [name, data] of [
    ['file', Buffer.from([255, 0, 1])],
    ['inline', Buffer.from('hello')],
  ]) {
    const id = events.find((e) => e.title === `Attach "${name}"`).callId;
    const [a] = events.find((e) => e.callId === id && e.type === 'after').attachments;
    assert.equal(a.name, name);
    assert.equal(a.sha1, createHash('sha1').update(data).digest('hex'));
    assert.deepEqual(files.get('resources/' + a.sha1), data);
    assert.ok(!('base64' in a));
  }
  const traces = [...files.keys()].filter((k) => k.endsWith('.trace') && k !== 'test.trace');
  assert.equal(traces.length, 2);
  const click = traces.flatMap(lines).find((e) => e.method === 'click');
  assert.ok(click.stepId);
  assert.ok(events.some((e) => e.stepId === click.stepId && e.title.startsWith('Click')));
});
test('concurrent newPage shares pending tracing start', async (t) => {
  const { info } = project(t),
    gate = Promise.withResolvers();
  let starts = 0;
  const { ctx } = context({
    start: () => {
      starts++;
      return gate.promise;
    },
    stop: async () => {},
  });
  await new Artifacts().begin(info, { trace: 'on' });
  const pages = active.run(info, () => Promise.all([protect(ctx).newPage(), protect(ctx).newPage()]));
  await tick();
  gate.resolve();
  await pages;
  assert.equal(starts, 1);
});
test('save waits for in-flight page close before archiving', async (t) => {
  const { info, path } = project(t),
    gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const { ctx, page } = context({
    start: async () => {},
    stop: async ({ path }) => {
      started.resolve();
      await gate.promise;
      const zip = new Zip([]);
      zip.add('trace.network', Buffer.from('finished'));
      writeFileSync(path, zip.finish());
    },
  });
  const save = await new Artifacts().begin(info, { trace: 'on' });
  await observe.get(info)(protect(ctx), protect(page));
  const closing = protect(page).close();
  await started.promise;
  const saving = save(async () => {});
  await tick();
  const early = info.attachments.length || existsSync(path('1.trace'));
  gate.resolve();
  await Promise.all([closing, saving]);
  assert.equal(early, false);
  assert.equal(entries(path('trace.zip')).get('0-trace.network').toString(), 'finished');
  assert.ok(!existsSync(path('1-0.zip')));
});
test('crashed stop leaves healthy stops and archive intact and removes partial files', async (t) => {
  const { info, dir, path } = project(t);
  let stops = 0;
  const save = await new Artifacts().begin(info, { trace: 'on' });
  for (const crash of [true, false])
    await observe.get(info)(
      context({
        start: async () => {},
        stop: async ({ path }) => {
          stops++;
          if (crash) {
            writeFileSync(path, 'broken');
            throw Error('disconnected');
          }
          const zip = new Zip([]);
          zip.add('trace.stacks', Buffer.from('survived'));
          writeFileSync(path, zip.finish());
        },
      }).ctx,
    );
  await save(async () => {});
  assert.equal(stops, 2);
  assert.equal(entries(path('trace.zip')).get('0-trace.stacks').toString(), 'survived');
  assert.deepEqual(
    readdirSync(dir).filter((s) => s.endsWith('.zip')),
    ['trace.zip'],
  );
});
test('passing failure-only mode never requests PNG encoding', async (t) => {
  const { info } = project(t),
    { ctx, page } = context();
  const shot = t.mock.method(page, 'screenshot');
  const save = await new Artifacts().begin(info, { screenshot: 'only-on-failure' });
  await observe.get(info)(ctx, page);
  await save(async () => {});
  assert.equal(shot.mock.callCount(), 0);
});
test('no orphan markdown without page', (t) => {
  const p = project(t, `test('empty',()=>{throw Error('oops')})`);
  assert.equal(p.run().code, 1);
  assert.ok(!existsSync(p.path('test-results/a-empty/error-context.md')));
});
test('screenshot off still attaches a real ARIA snapshot', (t) => {
  const p = project(
    t,
    `test('aria',async({page})=>{await page.setContent('<button>Visible</button>');throw Error('oops')})`,
  );
  const [r] = p.run().results;
  assert.deepEqual(
    r.attachments.map((a) => a.name),
    ['error-context'],
  );
  assert.match(readFileSync(r.attachments[0].path, 'utf8'), /button "Visible"/);
});
// @provenance verifies: rule_mw_pack_renderers_origin_isolation
test('packed screenshots belong to one worker', { skip: !process.env.MW_PACKED_PROXY }, (t) => {
  const p = project(
    t,
    `import {writeFileSync,existsSync} from 'node:fs';test.use({baseURL:'https://example.com/',screenshot:'on'});
    for(const i of [0,1])test('shot '+i,async({page})=>{writeFileSync('ready'+i,'');await expect.poll(()=>existsSync('ready'+(1-i))).toBe(true);await page.setContent('page '+i)})`,
  );
  const r = p.run('--pack-renderers', '--workers=2', '--fully-parallel');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.deepEqual(
    r.results.map((v) => v.attachments.length),
    [1, 1],
  );
});
test('step-free expect avoids allocating step state', (t) => {
  const { info } = project(t);
  active.run(info, () => step('match', 'expect', () => assert.equal(stepContext.getStore(), undefined)));
});
test('concurrent soft errors belong only to the owning step', async (t) => {
  const { info } = project(t);
  info.traceEvents = [];
  await active.run(info, () =>
    Promise.all([
      step('ok', 'test.step', async () => tick()),
      step('bad', 'test.step', async () => info.record(Error('soft'))),
    ]),
  );
  const errors = info.traceEvents
    .filter((e) => e.error)
    .map((e) => info.traceEvents.find((b) => b.callId === e.callId).title);
  assert.deepEqual(errors, ['bad']);
});
test('inactive main deadline stays cleared after independent hook', async (t) => {
  const { info } = project(t);
  info.timeout = 100;
  await info.independent(async () => {}, 10);
  clearTimeout(info.timer);
  assert.equal(info.timer, undefined);
});
test('beforeAll slow applies to the hook without changing the body timeout', (t) => {
  const p = project(t, `test.beforeAll(()=>test.slow());test('slow',({},i)=>expect(i.timeout).toBe(1000))`);
  assert.equal(p.run('--timeout=1000').code, 0);
});
test('suite hook deadlines do not replace the timeout visible through testInfo', t => {
  const p = project(t, `
    test.describe.configure({timeout:600});
    test.beforeAll(({},info)=>{
      expect(info.timeout).toBe(600);
      test.setTimeout(250);
      expect(info.timeout).toBe(600);
    });
    test('body',({},info)=>expect(info.timeout).toBe(600));
    test.afterAll(({},info)=>expect(info.timeout).toBe(600));`, '{timeout:200}');
  const r = p.run();
  assert.equal(r.code,0,JSON.stringify(r.results));
});
test('toPass uses the active hook deadline while testInfo exposes the test timeout', t => {
  const p = project(t, `
    test.describe.configure({timeout:100});
    test.beforeAll(async({},info)=>{
      expect(info.timeout).toBe(100);
      let n=0;
      await expect(()=>expect(++n).toBe(2)).toPass({intervals:[300]});
    });
    test('body',()=>{});`, '{timeout:1500}');
  const r = p.run();
  assert.equal(r.code,0,JSON.stringify(r.results));
});
test('toPass reserves the last 250ms of the active hook even with a longer matcher timeout', t => {
  const p = project(t, `
    test.describe.configure({timeout:500});
    test.beforeAll(async()=>{
      let n=0;
      await expect(()=>expect(++n).toBe(2)).toPass({timeout:3000,intervals:[850]});
    });
    test('body',()=>{});`, '{timeout:1000}');
  const r = p.run();
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'failed');
  assert.match(r.results[0].error.message,/Received: +1/);
});
test('a non-enumerable toPass property does not override the built-in deadline', t => {
  const p = project(t, `
    const x=expect.extend(Object.defineProperty({},'toPass',{value(){throw Error('wrong matcher')}}));
    test.beforeAll(async()=>{
      let n=0;
      await x(()=>expect(++n).toBe(2)).toPass({intervals:[850]});
    });
    test('body',()=>{});`, '{timeout:1000}');
  const r = p.run();
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'failed');
  assert.match(r.results[0].error.message,/Received: +1/);
});
test('custom toPass matchers receive function subjects and original options unchanged', t => {
  const p = project(t, `
    import {mergeExpects} from '@playwright/test';
    const options={marker:42};
    const x=expect.extend({toPass(fn,o){
      return {pass:o===options && fn()===42,message:()=>'missing marker'};
    }});
    test('custom',async()=>{
      await x(()=>42).toPass(options);
      await mergeExpects(x).configure({soft:true})(()=>42).toPass(options);
    });`);
  const r = p.run();
  assert.equal(r.code,0,JSON.stringify(r.results));
});
test('worker fixture and separately timed fixture keep their setup budgets for teardown', t => {
  for (const flags of ["scope:'worker'",'timeout:300']) {
    const p = project(t, `
      const local=test.extend({item:[async({},use)=>{
        test.setTimeout(100);
        await use(1);
        await new Promise(()=>{});
      },{${flags}}]});
      local.describe.configure({timeout:600});
      local('case',({item})=>{});`, '{timeout:200}');
    const r = p.run();
    assert.equal(r.code,1);
    const worker = flags.startsWith('scope');
    assert.equal(r.results[0].status,worker?'passed':'timedOut');
    const [error] = worker ? r.errors : r.results[0].errors;
    assert.match(error.message,/Fixture "item" timeout of 100ms exceeded during teardown\./);
  }
});
test('a failed suite hook keeps its error ahead of fixture cleanup failures', t => {
  const p = project(t, `
    const local=test.extend({
      item:async({},use)=>{await use(1);throw Error('fixture teardown')},
      other:async({},use)=>{await use(2);throw Error('other teardown')},
    });
    local.beforeAll(({item,other})=>{throw Error('hook error')});
    local('first',()=>{});
    local('next',()=>{});`);
  const r = p.run('--workers=1');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['skipped',-1]]);
  assert.deepEqual(r.results[0].errors.map(e=>e.message),['hook error','other teardown','fixture teardown']);
});
test('suite fixture teardown uses the hook or fixture deadline that owns it', t => {
  const p = project(t, `
    const local=test.extend({
      shared:async({},use)=>{await use(1);await new Promise(()=>{})},
      timed:[async({},use)=>{await use(1);test.setTimeout(200);await new Promise(()=>{})},{timeout:500}],
    });
    local.describe('shared',()=>{
      local.beforeAll(({shared})=>test.setTimeout(300));
      local('first',()=>{});
    });
    local.describe('timed',()=>{
      local.beforeAll(({timed})=>{});
      local('second',()=>{});
    });`, '{timeout:150}');
  const r = p.run('--workers=1');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>a.errors.map(e=>e.message)),[
    ['"beforeAll" hook timeout of 300ms exceeded.'],
    ['Fixture "timed" timeout of 200ms exceeded during teardown.'],
  ]);
});
test('slow in afterEach triples the active teardown timeout', t => {
  const p = project(t, `test.afterEach(()=>{test.slow();return new Promise(()=>{})});
    test('case',()=>test.setTimeout(50));`);
  const r = p.run('--timeout=300');
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors,[{message:'Test timeout of 900ms exceeded while running "afterEach" hook.'}]);
});

test('zero test timeout leaves teardown unlimited', async (t) => {
  const { info } = project(t);
  const scope = new Scope();
  await info.beginTeardown().run(async () => {}, () => 'unexpected timeout');
  scope.cleanup.push({ name: 'zero', dispose: () => new Promise((r) => setTimeout(r, 20)) });
  await scope.close(info);
  assert.deepEqual(info.errors, []);
});
test('hook and fixture independent deadlines report the owner', (t) => {
  const p = project(
    t,
    `test.describe('hook',()=>{test.beforeAll(()=>{test.setTimeout(25);return new Promise(()=>{})});test('timeout',()=>{})});
    const fx=test.extend({late:[async()=>new Promise(()=>{}),{timeout:25}]});fx('fixture',({late})=>{})`,
  );
  const { results } = p.run();
  assert.match(results[0].errors[0].message, /beforeAll.*25ms/);
  assert.match(results[1].errors[0].message, /late.*25ms/);
});
test('separator preserves positional filters', (t) => {
  const p = project(t);
  p.write('b.spec.ts', `import {test} from '@playwright/test';test('b',()=>{})`);
  assert.deepEqual(
    p.run('--', 'a.spec.ts').results.map((r) => r.title),
    ['a'],
  );
});
test('member and nested module assignments survive loader', (t) => {
  const p = project(
    t,
    `const obj={module:{}};obj.module.exports=7;function set(module){module.exports=9}test('member',()=>{expect(obj.module.exports).toBe(7);set(obj.module);expect(obj.module.exports).toBe(9)})`,
  );
  assert.equal(p.run().code, 0);
});
test('TypeScript configs respect declared and CommonJS path bindings', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.ts',
    `import path from 'node:path';const __dirname='.',__filename='a';module.exports={testDir:path.resolve(__dirname)}`,
  );
  assert.equal(p.run().code, 0);
  p.write('playwright.config.ts', `
    const path = require('node:path');
    require('node:assert/strict').equal(__filename, path.join(__dirname, 'playwright.config.ts'));
    module.exports = { testDir: __dirname };
  `);
  assert.equal(p.run().code, 0);
  p.write('package.json', '{}');
  assert.equal(p.run().code, 0);
});
function service(t, script, options = '') {
  const p = project(
    t,
    `test('ready',()=>expect(process.env.SERVICE).toBe('first'))`,
    `{webServer:{command:'exec node server.cjs',wait:{stderr:/ready (?<service>\\w+)/g},stderr:'ignore',timeout:2000,gracefulShutdown:{signal:'SIGTERM',timeout:250},${options}}}`,
  );
  p.write(
    'server.cjs',
    `const fs=require('node:fs');fs.writeFileSync('pid',String(process.pid));${script};console.error('ready first');setInterval(()=>{},1000)`,
  );
  return p;
}
test('global stderr match freezes first capture and graceful shutdown runs', (t) => {
  const p = service(
    t,
    `process.on('SIGTERM',()=>{fs.writeFileSync('done','ok');process.exit()});setImmediate(()=>console.error('ready second'))`,
  );
  assert.equal(p.run().code, 0);
  assert.equal(readFileSync(p.path('done'), 'utf8'), 'ok');
});
test('unresponsive graceful server receives SIGKILL', (t) => {
  const p = service(t, `process.on('SIGTERM',()=>fs.writeFileSync('ignored','yes'))`);
  assert.equal(p.run().code, 0);
  assert.ok(existsSync(p.path('ignored')));
  assert.throws(() => process.kill(Number(readFileSync(p.path('pid'))), 0), { code: 'ESRCH' });
});
test('detached grandchild retaining stdio cannot hold shutdown', (t) => {
  const p = service(
    t,
    `const g=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{detached:true,stdio:'inherit'});fs.writeFileSync('grand',String(g.pid));g.unref()`,
  );
  const start = Date.now();
  try {
    assert.equal(p.run().code, 0);
    assert.ok(Date.now() - start < 6000);
  } finally {
    if (existsSync(p.path('grand')))
      try {
        process.kill(Number(readFileSync(p.path('grand'))), 'SIGKILL');
      } catch (e) {
        assert.equal(e.code, 'ESRCH');
      }
  }
});
test('readiness requires both endpoint and wait', (t) => {
  const p = service(t, '', `url:'http://127.0.0.1:0',timeout:600`);
  const r = p.run();
  assert.equal(r.code, 1);
  assert.match(JSON.stringify(r.errors), /Timed out waiting/);
});
test('gracefulShutdown alone is not a readiness condition', (t) => {
  const p = service(t, '', 'wait:undefined,timeout:400');
  assert.equal(p.run().code, 1);
  assert.ok(!existsSync(p.path('pid')));
});
test('SIGTERM during initial probe leaves no child', { timeout: 10000 }, async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const p = service(t, '', `url:'http://127.0.0.1:${server.address().port}'`);
  const child = spawn(process.execPath, p.args, { cwd: p.dir });
  t.after(() => child.kill('SIGKILL'));
  const exit = once(child, 'exit');
  const [, res] = await once(server, 'request');
  child.kill('SIGTERM');
  res.writeHead(503).end();
  assert.equal((await exit)[0], 143);
  assert.ok(!existsSync(p.path('pid')));
});
test('SIGKILL fallback reaches a stubborn child of the command shell', (t) => {
  const p = service(
    t,
    `process.on('SIGTERM',()=>fs.writeFileSync('ignored','yes'))`,
    `command:'echo boot && node server.cjs'`,
  );
  assert.equal(p.run().code, 0);
  assert.ok(existsSync(p.path('ignored')));
  const pid = Number(readFileSync(p.path('pid')));
  if (existsSync(`/proc/${pid}/stat`) && !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')) {
    process.kill(pid, 'SIGKILL');
    assert.fail('server still running');
  }
});
test('timeout closes the active step and inline type imports', (t) => {
  const p = project(
    t,
    `test('step',async()=>{await test.step('blocked',()=>new Promise(()=>{}))})`,
    `{timeout:100}`,
  );
  p.write(
    'reporter.ts',
    `import { type Reporter, type TestStep } from '@playwright/test/reporter';
    import {writeFileSync} from 'node:fs';export default class R implements Reporter {
      onStepEnd(t,r,s:TestStep){if(s.title==='blocked')writeFileSync('closed',String(s.error?.message ?? 'closed'))}
    }`,
  );
  const run = p.run('--reporter=./reporter.ts,json');
  assert.equal(run.code, 1);
  assert.equal(readFileSync(p.path('closed'), 'utf8'), 'closed');
  assert.match(run.suites[0].specs[0].tests[0].results[0].errors[0].message, /timeout of 100ms/);
});
test('global setup sees the port baseURL', async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const p = project(t, '', `{webServer:{port:${port},reuseExistingServer:true},globalSetup:'./setup.ts'}`);
  p.write(
    'setup.ts',
    `export default config=>{if(config.projects[0].use.baseURL!=='http://localhost:${port}')throw Error('missing URL')}`,
  );
  assert.equal(p.run().code, 0);
});
test('end-of-run suite reporters can inspect nested result steps without step callbacks', (t) => {
  const p = project(t, `test('tree',()=>test.step('inner',async()=>expect(true).toBe(true)))`);
  p.write(
    'reporter.ts',
    `import {writeFileSync} from 'node:fs';export default class {
    onBegin(config,suite){this.suite=suite}
    onEnd(){const steps=this.suite.allTests()[0].results[0].steps;
      writeFileSync('tree',JSON.stringify(steps.map(s=>[s.category,s.steps.map(child=>child.category)])))}}`,
  );
  assert.equal(p.run('--reporter=./reporter.ts,json').code, 0);
  assert.deepEqual(JSON.parse(readFileSync(p.path('tree'))), [
    ['hook', []],
    ['test.step', ['expect']],
    ['hook', []],
  ]);
});
test('separator keeps custom flags in argv without turning them into file filters', (t) => {
  const p = project(t, `test('argv',({},info)=>expect(info.config.argv).toContain('--env=staging'))`);
  assert.equal(p.run('--', '--env=staging').code, 0);
});
test('a non-printing custom reporter without stream callbacks gets default terminal output', (t) => {
  const p = project(t, '', `{reporter:'./r.ts'}`);
  p.write('r.ts', `export default class { printsToStdio() { return false; } }`);
  const result = spawnSync(process.execPath, [p.args[0]], { cwd: p.dir, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 passed/);
});
test('custom reporter without stream callbacks preserves global setup output and argv', (t) => {
  const p = project(t, '', `{reporter:'./r.ts',globalSetup:'./setup.ts'}`);
  p.write('r.ts', `export default class {onBegin(config){console.log('reporter:',config.argv.at(-1))}}`);
  p.write('setup.ts', `export default config=>console.log('setup:',config.argv.at(-1))`);
  const result = spawnSync(process.execPath, [p.args[0], '--', '--env=staging'], {
    cwd: p.dir,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.match(result.stdout, /setup: --env=staging/);
  assert.match(result.stdout, /reporter: --env=staging/);
});
