import {read} from './read.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

function run(t, source, args = [], env = {}, extension = 'ts') {
  mkdirSync('evidence', { recursive: true });
  const dir = mkdtempSync(resolve('run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, 'case.spec.' + extension);
  writeFileSync(path, source);
  const result = spawnSync(process.execPath, ['src/runner.ts', '--reporter=json', ...args, path], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 20000,
  });
  assert.ok(result.stdout, result.stderr || String(result.error));
  return { ...read(result.stdout), code: result.status };
}
test('manual browser contexts inherit only the current slot baseURL', (t) => {
  const { code, results, peakOverlap } = run(t, `
    import {test} from '@playwright/test';
    import assert from 'node:assert/strict';
    for (const baseURL of ['http://one.invalid', 'http://two.invalid']) test.describe(baseURL, () => {
      test.use({baseURL, contextOptions:{baseURL:'http://fallback.invalid'}});
      test('context defaults', async ({browser}) => {
        for (const options of [undefined, {storageState:undefined}, {baseURL:'http://other.invalid'}, {baseURL:undefined}]) {
          const context = await browser.newContext(options);
          try {
            const page = await context.newPage();
            await page.route('**/*', route => route.fulfill({body:'ok'}));
            if (options && 'baseURL' in options && options.baseURL === undefined) {
              await assert.rejects(page.goto('/path'), /invalid URL/i);
            } else {
              await page.goto('/path');
              assert.equal(page.url(), (options?.baseURL ?? baseURL) + '/path');
            }
          } finally {
            await context.close();
          }
        }
        assert.throws(() => browser.newContext({ignoreHTTPSErrors:true}), /Strict isolation/);
      });
    });
  `, ['--workers=2', '--roots=1', '--fully-parallel', '--strict-isolation']);
  assert.equal(code, 0, JSON.stringify(results));
  assert.equal(peakOverlap, 2);
});

test('a baseURL fixture factory is never passed to browser.newContext', (t) => {
  const { code, results } = run(t, `
    import {test} from '@playwright/test';
    test.use({baseURL:'http://example.invalid'});
    test.describe('factory', () => {
      test.use({baseURL:async ({baseURL},use)=>use(baseURL+'/api')});
      test('manual',async ({browser}) => {
        const context = await browser.newContext();
        await context.close();
      });
    });
  `);
  assert.equal(code, 0, JSON.stringify(results));
});

test('TS modules have independent slot state and step info survives await', (t) => {
  const { results, code, peakOverlap } = run(
    t,
    `import {test,expect} from '@playwright/test';
 test.describe.configure({mode:'parallel'});
 let n:number=0;
 for(const i of [0,1]) test('case '+i, async({},info)=>{
 expect(++n).toBe(1);await new Promise(resolve=>setTimeout(resolve,100));
 expect(await test.step('read',async()=>test.info())).toBe(info);
 });`,
    ['--workers=2'],
  );
  assert.equal(code, 0, JSON.stringify(results));
  assert.equal(new Set(results.map((x) => x.parallelIndex)).size, 2);
  assert.equal(peakOverlap, 2);
});
test('CJS config discovers TypeScript specs importing dashboard JSON without attributes', (t) => {
  const dir = mkdtempSync(resolve('dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => writeFileSync(resolve(dir, name), value);
  write('package.json', '{"type":"module"}');
  write('playwright.config.cjs', `module.exports = { testDir: 'dashboards-suite', fullyParallel: true };`);
  mkdirSync(resolve(dir, 'dashboards-suite'));
  write('dashboard.json', '{"title":"Dashboard links"}');
  write('dashboards-suite/links.spec.ts', `import {test, Page, Locator} from '@playwright/test';
    import dashboard from '../dashboard.json';
    import {createRequire} from 'node:module';
    const require = createRequire(import.meta.url);
    const cells: (Page | Locator)[] = require('../cells.json');
    test(dashboard.title, () => test.expect(cells).toHaveLength(0));`);
  write('cells.json', '[]');
  const result = spawnSync(process.execPath, [resolve('src/runner.ts'), '--list'], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Dashboard links/);
});
for (const [name, files, body] of [
  ['JSX and TSX', {
    'page.tsx': 'export const X = () => <div>hi</div>;',
    'view.jsx': 'export const View = () => <X />;',
  }, `import {X} from './page.tsx'; import {View} from './view.jsx'; test(X.name + View.name, () => {});`],
  ['typed modules and shebang', {
    'page.mts': `#!/usr/bin/env node
import {Page} from '@playwright/test';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
export const label = (p?: Page) => require('node:path').basename('/case');`,
    'title.cts': `import {Page} from '@playwright/test'; export const title = (p?: Page) => 'title';`,
  }, `import {label} from './page.mts'; import {title} from './title.cts'; test(label()+title(), () => {});`],
  ['decorated class', {
    'decorated.ts': `function dec(target: Function) { Object.assign(target, {label:'decorated'}); }
@dec class C {}
if (C.label !== 'decorated') throw Error('missing decorator');`,
  }, `import './decorated'; test('decorated', () => {});`],
  ['JSON module identity', { 'data.json': '{"value":42}' },
    `import a from './data.json'; import b from './data.json' with { type: 'json' };
    if (a !== b) throw Error('duplicate JSON'); test('identity', () => {});`],
  ['local CommonJS requiring an ESM re-export', {
    'value.mjs': `export const value = 'local';`,
    'helper.mjs': `export {value} from './value.mjs';`,
    'local.cjs': `module.exports = require('./helper.mjs').value;`,
  }, `import label from './local.cjs'; test(label, () => {});`],
]) {
  test(`module discovery: ${name}`, (t) => {
    const dir = mkdtempSync(resolve('discovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(files)) writeFileSync(resolve(dir, file), text);
    const spec = resolve(dir, 'module.spec.ts');
    writeFileSync(spec, `import {test} from '@playwright/test';\n${body}`);
    const result = spawnSync(process.execPath, ['src/runner.ts', '--list', spec], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Total: 1 test/);
  });
}
test('CommonJS uses the DSL and soft failures continue', (t) => {
  const { results, code } = run(
    t,
    `const {test,expect}=require('@playwright/test');
 test('soft',()=>{expect.soft(1).toBe(2);expect.soft('a').not.toBe('a')})`,
    [],
    {},
    'cjs',
  );
  assert.equal(code, 1);
  assert.equal(results[0].errors.length, 2);
});
test('ESM specs collect CommonJS plugin fixtures without loading a second test runtime', (t) => {
  const dir = mkdtempSync(resolve('plugin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = resolve(dir, 'node_modules/plugin');
  const peer = resolve(dir, 'node_modules/@playwright/test');
  mkdirSync(plugin, { recursive: true });
  mkdirSync(peer, { recursive: true });
  writeFileSync(resolve(peer, 'index.js'), `throw Error('second runtime')`);
  writeFileSync(resolve(plugin, 'value.mjs'), 'export const answer = 42;');
  writeFileSync(resolve(plugin, 'helpers.mjs'), `export {answer} from './value.mjs';`);
  writeFileSync(resolve(plugin, 'index.js'), `exports.test = require('@playwright/test').test.extend({
    answer: require('./helpers.mjs').answer
  });`);
  const spec = resolve(dir, 'plugin.spec.ts');
  writeFileSync(spec, `import {test} from 'plugin'; test('plugin', async ({answer}) => test.expect(answer).toBe(42));`);
  const result = spawnSync(process.execPath, ['src/runner.ts', '--reporter=json', spec], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(read(result.stdout).results[0].status, 'passed');
});
test('serial retries replay prefix and skip tail', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';
 test.describe.serial('group',()=>{test.describe.configure({retries:1});
 test('a',()=>{});test('b',()=>{if(!test.info().retry)throw Error('retry')});test('c',()=>{})});`,
  );
  assert.deepEqual(
    results.map((x) => x.status),
    ['passed', 'failed', 'skipped', 'passed', 'passed', 'passed'],
  );
});
test('teardown unwinds a failing dependency chain in reverse order', (t) => {
  const { results } = run(
    t,
    `import {test as base} from '@playwright/test';
 const test=base.extend({a:async({},use)=>{await use(1);throw Error('outer')},
 b:async({a},use)=>{await use(a);throw Error('inner')},c:async({b})=>{throw Error('setup')}});
 test('broken',({c})=>{})`,
  );
  assert.deepEqual(
    results[0].errors.map((e) => e.message),
    ['setup', 'inner', 'outer'],
  );
});
test('snapshot matchers work outside the stock runner', (t) => {
  const { results, code } = run(
    t,
    `import {test,expect} from '@playwright/test';
 test('snap',async({page})=>{await page.setContent('<button>Go</button>');
 expect('abc').toMatchSnapshot('text.txt');
 await expect(page).toHaveScreenshot('page.png');
 await expect(page.locator('body')).toMatchAriaSnapshot('- button "Go"')});`,
    ['--update-snapshots'],
  );
  assert.equal(code, 0, JSON.stringify(results));
});
test('Rust admission and coordinator leases complete once', async (t) => {
  const child = spawn(process.env.MILLWRIGHT_SCHED || 'millwright-sched', ['serve', '--bind=127.0.0.1:0']);
  t.after(() => child.kill());
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    once(child, 'exit').then(() => {
      throw Error('coord exited');
    }),
  ]);
  const url = JSON.parse(line).listening;
  const { results, code } = run(
    t,
    `import {test} from '@playwright/test';
    test.describe.configure({mode:'parallel'});
    for (const name of ['a','b','c']) test(name,()=>{})`,
    ['--adaptive', '--workers=2'],
    { MILLWRIGHT_COORDINATOR_URL: url, MILLWRIGHT_RUN_ID: 'integration' },
  );
  assert.equal(code, 0);
  assert.deepEqual(results.map((r) => r.title).sort(), ['a', 'b', 'c']);
  const response = await fetch(`${url}/v1/runs/integration/status`, {
    headers: { Authorization: `Bearer ${process.env.MILLWRIGHT_COORD_TOKEN ?? ''}` },
  });
  const status = await response.json();
  assert.equal(status.completed, 3);
  assert.equal(status.leased, 0);
});
test('only selected tests receive option, auto and hook fixtures', (t) => {
  const { results, code } = run(
    t,
    `import {test as base,mergeTests,expect} from '@playwright/test';
 let initialized=false;
 const test=mergeTests(base.extend({enabled:[false,{option:true}]}),base.extend({
   marker:[async({},use)=>{initialized=true;await use();initialized=false},{auto:true}]}));
 test.use({enabled:true});
 test.beforeEach(({enabled})=>expect(enabled&&initialized).toBe(true));
 test('excluded',()=>{throw Error('wrong selection')});
 test('selected',async({},info)=>{await info.attach('txt',{body:'ok'})});
 `,
    ['--grep=case\\.spec\\.ts selected$'],
  );
  assert.equal(code, 0, JSON.stringify(results));
  assert.equal(results.length, 1);
  assert.equal(results[0].attachments[0].name, 'txt');
});
test('strict mode rejects unsafe options before context use', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';
 test.use({contextOptions:{ignoreHTTPSErrors:true}});
 test('strict',({context})=>{throw Error('unsafe context')})`,
    ['--strict-isolation'],
  );
  assert.match(results[0].errors[0].message, /Strict isolation/);
});
test('suite metadata and conditional modifiers stay scoped', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';
    test.describe.serial('first',{tag:'@demo'},()=>{
      test.describe.configure({retries:1});
      test.skip(({browserName})=>browserName==='chromium','not supported');
      test('skip',()=>{throw Error('must not run')});
    });
    test.describe.serial('second',()=>{
      test('once',()=>{throw Error('one attempt only')});
    });`,
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ['skipped', 'failed'],
  );
});
// @provenance verification: examples
// @provenance rule: rule_mw_scheduler_protocol
test('scheduler protocol rejects a zero target before dispatch', (t) => {
  const dir = mkdtempSync(resolve('scheduler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = resolve(dir, 'invalid-scheduler');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
 process.stdin.on('data',()=>console.log('{"ok":true,"target_workers":0}'));`,
    { mode: 0o755 },
  );
  const file = resolve(dir, 'invalid.spec.js');
  writeFileSync(file, `import {test} from '@playwright/test';test('never',()=>{})`);
  const result = spawnSync(process.execPath, ['src/runner.ts', file], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, MILLWRIGHT_SCHED: binary },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid scheduler reply/);
});
test('four CJS workers retry independently', (t) => {
  const { results, code } = run(
    t,
    `const {test}=require('@playwright/test');test.describe.configure({mode:'parallel'});for(let i=0;i<4;i++)test(String(i),async({},info)=>{if(!info.retry)throw Error('retry')})`,
    ['--workers=4', '--retries=1'],
    {},
    'cjs',
  );
  assert.equal(results.filter((r) => r.status === 'passed').length, 4);
  assert.equal(code, 0);
});
test('route and console callbacks keep their slot', (t) => {
  const { results, code, peakOverlap } = run(
    t,
    `import {test,expect} from '@playwright/test';test.describe.configure({mode:'parallel'});for(let i=0;i<4;i++)test(String(i),async({page},info)=>{const seen=[];page.on('console',()=>seen.push(test.info().title));await page.route('**/*',r=>{seen.push(test.info().title);return r.fulfill({contentType:'text/html',body:'<script>console.log(1)</script>'})});await page.goto('http://slot.test');expect(seen).toEqual([info.title,info.title])})`,
    ['--workers=4'],
  );
  assert.equal(code, 0, JSON.stringify(results));
  assert.ok(peakOverlap > 1);
});
test('overrides resolve parent page and custom layers', (t) => {
  const { code, results } = run(
    t,
    `import {test as base,expect} from '@playwright/test';const test=base.extend({x:1}).extend({x:async({x},use)=>use(x+1),page:async({page},use)=>{await page.setContent('ready');await use(page)}});test('layers',async({x,page})=>{expect(x).toBe(2);expect(await page.textContent('body')).toBe('ready')})`,
  );
  assert.equal(code, 0, JSON.stringify(results));
});
test('skip declarations, steps and conditional setup', (t) => {
  const { results } = run(
    t,
    `import {test} from 'playwright/test';test.fixme('todo');test.skip('later');test('step',async()=>test.step('skip',async step=>test.skip()));test('live',({},info)=>test.expect(info.titlePath.at(-1)).toBe('live'));test.describe('conditional',()=>{test.skip(()=>true);test.afterEach(()=>{throw Error('not entered')});test('hidden',()=>{})})`,
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ['skipped', 'skipped', 'skipped', 'passed', 'skipped'],
  );
});
test('rejection belongs to one of two concurrent slots', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';test.describe.configure({mode:'parallel'});test('reject',async()=>{Promise.reject(Error('owner'));await new Promise(r=>setTimeout(r,30))});test('sibling',async()=>{await new Promise(r=>setTimeout(r,120))})`,
    ['--workers=2'],
  );
  assert.deepEqual(results.map((r) => [r.title, r.status]).sort(), [
    ['reject', 'failed'],
    ['sibling', 'passed'],
  ]);
  assert.equal(results[0].errors[0].message, 'owner');
});
test('worker fixtures reuse slots and teardown timeout cannot stall exit', (t) => {
  const { results } = run(
    t,
    `import {test as base,expect} from '@playwright/test';let setups=0;const test=base.extend({shared:[async({},use)=>use(++setups),{scope:'worker'}],hung:async({},use)=>{await use(1);await new Promise(()=>{})}});test.describe.configure({mode:'parallel'});for(let i=0;i<4;i++)test('case '+i,({shared})=>expect(shared).toBe(1));test('hang',({hung})=>test.setTimeout(100))`,
    ['--timeout=100'],
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ['passed', 'passed', 'passed', 'passed', 'timedOut'],
  );
  assert.equal(new Set(results.map((r) => r.workerIndex)).size, 1);
});
test('configured, extended, merged and polled soft assertions retain the owner', (t) => {
  const { results } = run(
    t,
    `import {test,expect,mergeExpects} from '@playwright/test';const x=expect.extend({toPass(){return {pass:false,message:()=> 'custom'}}});test('soft',async()=>{expect.configure({soft:true})(1).toBe(2);mergeExpects(x).soft(1).toPass();await expect.soft.poll(()=>1,{timeout:50}).toBe(2);expect.soft.configure({timeout:50})(1).toBe(2)})`,
  );
  assert.equal(results[0].errors.length, 4, JSON.stringify(results));
});
test(
  'packed pages use different synthetic hosts and one renderer pool',
  { skip: !process.env.MW_PACKED_PROXY },
  (t) => {
    const { results, code } = run(
      t,
      `import {test,expect} from '@playwright/test';test.use({baseURL:'https://example.com/',storageState:{cookies:[],origins:[{origin:'https://example.com',localStorage:[{name:'k',value:'seed'}]}]}});test.describe.configure({mode:'parallel'});for(let i=0;i<4;i++)test('packed '+i,async({page},info)=>{
      await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'ok'}));
      const handler=r=>r.fulfill({contentType:'text/html',body:'api'});
      await page.route('/api/probe',handler);await page.goto('/api/probe');
      expect(await page.textContent('body')).toBe('api');
      await page.unroute('/api/probe',handler);await page.goto('/api/probe');
      expect(await page.textContent('body')).toBe('ok');
      expect(page.url()).toBe('https://example.com/api/probe');
      expect(await page.evaluate(()=>[localStorage.k,localStorage.dirty])).toEqual(['seed',undefined]);
      await page.evaluate(()=>localStorage.dirty='yes');
      const host=await page.evaluate(()=>location.hostname);expect(host.endsWith('.localhost')).toBeTruthy();await info.attach(host,{body:'host'})})`,
      ['--pack-renderers', '--workers=2'],
      { MW_ASSET_PROXY: process.env.MW_PACKED_PROXY, MW_SUT_ORIGIN: 'https://example.com' },
    );
    assert.equal(code, 0, JSON.stringify(results));
    assert.equal(new Set(results.map((r) => r.attachments[0].name)).size, 2);
  },
);
test(
  'packed origin reuse clears shared storage and tracks popups',
  { skip: !process.env.MW_PACKED_PROXY },
  (t) => {
    const r = run(
      t,
      `import {test,expect} from '@playwright/test';
  test.use({baseURL:'https://example.com'});
  for(let i=0;i<2;i++)test('shared '+i,async({page,context})=>{
    await page.route('/probe',r=>r.fulfill({contentType:'text/html',body:'ok'}));
    await page.goto('/probe');
    expect(await page.evaluate(()=>localStorage.getItem('dirty'))).toBeNull();
    await page.evaluate(()=>localStorage.dirty='yes');
    const popup=page.waitForEvent('popup');
    await page.evaluate(()=>window.open('about:blank'));
    const child=await popup;
    expect(child.context()===context).toBe(true);
    expect(context.pages().length).toBe(2);
    await child.close();
    expect(context.pages().length).toBe(1);
  })`,
      ['--pack-renderers', '--workers=1', '--timeout=4000'],
      { MW_ASSET_PROXY: process.env.MW_PACKED_PROXY, MW_SUT_ORIGIN: 'https://example.com' },
    );
    assert.equal(r.code, 0, JSON.stringify(r.results));
  },
);
test('virtual exit does not interrupt an overlapping sibling', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';test.describe.configure({mode:'parallel'});test('exit',async()=>{await new Promise(r=>setTimeout(r,40));process.exit(17)});test('sibling',async()=>{await new Promise(r=>setTimeout(r,150))})`,
    ['--workers=2'],
  );
  assert.deepEqual(results.map((r) => [r.title, r.status]).sort(), [
    ['exit', 'failed'],
    ['sibling', 'passed'],
  ]);
  assert.match(results[0].errors[0].message, /exited unexpectedly/);
});
test('a skipped step continues the test', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';test('step',async()=>{await test.step('part',async step=>step.skip());throw Error('continued')})`,
  );
  assert.equal(results[0].errors[0]?.message, 'continued');
});
test('strict browser and launch options, changing profiles in one slot', (t) => {
  const { results } = run(
    t,
    `import {test} from '@playwright/test';
    const unsafe=test.extend({launchOptions:[{args:['--ignore-certificate-errors']},{scope:'worker',option:true}]});
    test('safe',async({browser})=>{await browser.newContext()});
    unsafe('args',async({browser})=>{});
    test('context',async({browser})=>{await browser.newContext({ignoreHTTPSErrors:true})})`,
    ['--strict-isolation'],
  );
  assert.equal(results.length, 3);
  assert.equal(results[0].status, 'passed');
  for (const r of results.slice(1)) {
    assert.match(r.errors[0]?.message ?? '', /Strict isolation/);
  }
});
test('project dependencies, config hooks, path aliases and reporter arrays', (t) => {
  const dir = mkdtempSync(resolve('evidence/projects-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, text) => writeFileSync(resolve(dir, name), text);
  write(
    'playwright.config.mts',
    `import {defineConfig} from 'playwright/test';export default defineConfig({workers:'10%',reporter:[['junit',{outputFile:'site/results.xml'}],['json']],globalSetup:'./start.ts',globalTeardown:'./end.ts',projects:[{name:'seed',testMatch:'**/seed.spec.ts',teardown:'clean'},{name:'clean',testMatch:'**/clean.spec.ts'},{name:'main',dependencies:['seed'],use:{baseURL:'https://example.com'},testMatch:'**/main.spec.ts'}]})`,
  );
  write('start.ts', `export default ()=>{process.env.INIT='yes'}`);
  write('end.ts', `import {writeFileSync} from 'node:fs';export default ()=>writeFileSync('done','ok')`);
  write('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@utils/*': ['./lib/*'] } } }));
  mkdirSync(resolve(dir, 'lib'));
  write('lib/counter.ts', 'let n=0;export function next(){return ++n}');
  for (const name of ['seed', 'clean']) {
    write(name + '.spec.ts', `import {test} from 'playwright/test';test('${name}',()=>{})`);
  }
  write(
    'main.spec.ts',
    `import {test,expect} from 'playwright/test';import {next} from '@utils/counter';test.describe.parallel('suite',{tag:'@tag'},()=>{for(let i=0;i<2;i++)test('case'+i,async({baseURL},info)=>{console.log('log');expect(info.project.use.baseURL).toBe(baseURL);expect(process.env.INIT).toBe('yes');expect(next()).toBe(1);await new Promise(r=>setTimeout(r,80))})})`,
  );
  const result = spawnSync(process.execPath, [resolve('src/runner.ts'), '--project=main', '--workers=2'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const { results } = read(result.stdout);
  assert.deepEqual(
    results.map((r) => r.project.name),
    ['seed', 'main', 'main', 'clean'],
  );
  assert.ok(existsSync(resolve(dir, 'done')));
  assert.ok(existsSync(resolve(dir, 'site/results.xml')));
});
