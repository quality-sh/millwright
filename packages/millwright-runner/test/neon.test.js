import {read} from './read.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { schedule } from '../src/scheduler.ts';

function project(t, source) {
  mkdirSync('evidence', { recursive: true });
  const cwd = mkdtempSync(resolve('evidence/neon-'));
  writeFileSync(join(cwd,'package.json'),'{"type":"module"}');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, 'test.spec.ts'),
    `import {test as base,expect} from '@playwright/test';\n${source}`,
  );
  function run(...args) {
    const p = spawnSync(
      process.execPath,
      [resolve('src/runner.ts'), '--reporter=json', ...args, 'test.spec.ts'],
      { cwd, encoding: 'utf8', timeout: 30000 },
    );
    assert.ok(p.stdout, p.stderr);
    return { ...read(p.stdout), code: p.status };
  }
  return { cwd, run };
}

function configuredProject(t, use, source, count = 1) {
  const { cwd, run } = project(t, source);
  writeFileSync(join(cwd, 'playwright.config.cjs'), `module.exports = { use: ${JSON.stringify(use)} };`);
  const { code, results } = run('--workers=1');
  assert.equal(code, 0, JSON.stringify(results));
  assert.deepEqual(results.map((r) => r.status), Array(count).fill('passed'));
}

function workerOption(t, source, count = 1) {
  configuredProject(t, { provisioningRootDir: '/tmp/prov' }, `
    const t1 = base.extend({
      provisioningRootDir: ['', { option: true, scope: 'worker' }],
      pluginConfig: [async ({ provisioningRootDir }, use) => use(provisioningRootDir + '/ok'), { scope: 'worker' }],
    });
    ${source}
  `, count);
}

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('launch and context fixtures read the resolved option bag, including null and false', t => {
  configuredProject(t, {
    launchOptions: { headless: false, channel: 'chrome' },
    contextOptions: { viewport: null, acceptDownloads: false, locale: 'fr-FR', permissions: ['geolocation'] },
  }, `
    const test = base.extend({
      contextOptions: async ({ contextOptions }, use) => use({ ...contextOptions, offline: true }),
    });
    test('fallback', ({ headless, channel, locale, viewport, acceptDownloads, permissions, offline }) => {
      expect([headless, channel, locale, viewport, acceptDownloads, permissions, offline])
        .toEqual([false, 'chrome', 'fr-FR', null, false, ['geolocation'], true]);
    });
  `);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('explicit option fixtures override nested defaults on the actual browser and page', t => {
  configuredProject(t, {
    launchOptions: { channel: 'not-a-browser', headless: false },
    channel: 'chromium-headless-shell', headless: true,
    contextOptions: { locale: 'fr-FR', viewport: { width: 700, height: 500 }, offline: true },
    offline: false,
  }, `
    const test = base.extend({
      locale: async ({ locale }, use) => use(locale === 'fr-FR' ? 'de-DE' : 'en-US'),
    });
    test.use({viewport: { width: 400, height: 300 }});
    test('effective', async ({ page, offline, locale, viewport }) => {
      expect([offline, locale, viewport]).toEqual([false, 'de-DE', {width: 400, height: 300}]);
      expect(page.viewportSize()).toEqual(viewport);
      expect(await page.evaluate(() => [navigator.language, navigator.onLine])).toEqual(['de-DE', true]);
    });
  `);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('undefined worker overrides retain nested launch options on built-in and manual launches', t => {
  const { cwd, run } = project(t, `
    const test = base.extend({
      channel: [async ({}, use) => use(undefined), {scope:'worker'}],
    });
    test('built-in', async ({browser}) => { await browser.close(); });
    test('manual', async ({playwright}) => { await (await playwright.chromium.launch()).close(); });
  `);
  writeFileSync(join(cwd, 'playwright.config.cjs'), `module.exports={use:{launchOptions:{channel:'not-a-browser'}}}`);
  const { results } = run('--workers=1');
  assert.equal(results.length, 2);
  for (const result of results) assert.match(result.error?.message ?? result.status, /not-a-browser/);
});

test('browser launch options cannot depend on the browser that uses them', t => {
  const { run } = project(t, `
    const test = base.extend({launchOptions:[async ({browser},use)=>use({}),{scope:'worker'}]});
    test('cycle', async ({browser})=>{await browser.close()});
  `);
  assert.match(JSON.stringify(run()), /dependency cycle/);
});

test('a non-browser test can inspect a null launch channel', t => {
  configuredProject(t, {launchOptions:{channel:null}}, `base('unit', ({channel})=>expect(channel).toBe(null));`);
});

test('afterAll retains launch defaults when the last test is statically skipped', t => {
  const { cwd, run } = project(t, `
    base.afterAll(async ({browser}) => { await browser.close(); });
    base('first', () => {});
    base.skip('last', () => {});
  `);
  writeFileSync(join(cwd, 'playwright.config.cjs'), `module.exports={use:{launchOptions:{channel:'not-a-browser'}}}`);
  const report = run('--workers=1');
  assert.match(JSON.stringify(report), /not-a-browser/);
  assert.equal(report.code, 1);
});

test('default browser type and lazy environment values resolve in their owning scopes', t => {
  configuredProject(t, { defaultBrowserType: 'firefox' }, `
    base.beforeAll(() => { process.env.PLAYWRIGHT_TEST_BASE_URL = 'https://ready.test'; });
    base('derived', ({ browserName, baseURL }) => {
      expect(browserName).toBe('firefox');
      expect(baseURL).toBe('https://ready.test');
    });
  `);
});

test('fallback options preserve fixture identity, nullable values and nullish defaults', t => {
  configuredProject(t, { contextOptions: { locale:null, colorScheme:null }, launchOptions: {headless:null} }, `
    const test = base.extend({ copy: async ({viewport}, use) => use(viewport) });
    test('defaults', ({copy, viewport, headless, locale, colorScheme}) => {
      expect(copy).toBe(viewport);
      expect([headless, locale, colorScheme]).toEqual([true, 'en-US', null]);
    });
  `);
});

test('built-in options have Playwright defaults without a launch or context bag', t => {
  configuredProject(t, {}, `
    base('defaults', ({ headless, contextOptions, locale, viewport, colorScheme, serviceWorkers, offline }) => {
      expect([headless, contextOptions, locale, viewport, colorScheme, serviceWorkers, offline])
        .toEqual([true, {}, 'en-US', {width: 1280, height: 720}, 'light', 'allow', false]);
    });
  `);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('undefined resets an option to its configured or declared value across extension layers', t => {
  configuredProject(t, { fruit: 'apple' }, `
    const original = base.extend({ fruit: ['pear', {option: true}], count: [0, {option: true}] });
    const changed = original.extend({ fruit: ['plum', {scope: 'test'}], count: 5 });
    const check = ({ fruit, count }) => expect([fruit, count]).toEqual(['apple', 0]);
    changed.extend({ fruit: undefined, count: undefined })('extend', check);
    changed.describe('suite', () => {
      changed.use({fruit: undefined, count: undefined});
      changed('use', check);
    });
  `, 2);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('mergeTests keeps common ancestors once and distinct overrides in declaration order', t => {
  configuredProject(t, {}, `
    import {mergeTests} from '@playwright/test';
    const root = base.extend({ value: 'root' });
    const suffix = async ({value},use) => use(value + '!');
    const left = root.extend({value: suffix});
    const right = root.extend({value: suffix});
    const test = mergeTests(mergeTests(left, right), left);
    test('merged', ({value}) => expect(value).toBe('root!!'));
  `);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('extend and mergeTests reject swapped argument types during collection', t => {
  for (const [expression, hint] of [
    ['base.extend(base.extend({}))', 'Did you mean to call mergeTests()?'],
    ['mergeTests(base, {})', 'Did you mean to call test.extend() with fixtures instead?'],
  ]) {
    const { run } = project(t, `
      import {mergeTests} from '@playwright/test';
      ${expression}('never runs', () => {});
    `);
    const result = run();
    assert.equal(result.code, 1);
    assert.equal(result.results.length, 0);
    assert.ok(result.errors[0].message.includes(hint), result.errors[0].message);
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('a callable then fixture stays data in factories, hooks and test bodies', t => {
  configuredProject(t, {}, `
    const test = base.extend({
      then: async ({},use) => use(() => { throw Error('called as a promise'); }),
      copy: async ({then},use) => use(then),
    });
    test.beforeEach(({then, copy}) => expect(copy).toBe(then));
    test('function', ({then}) => expect(typeof then).toBe('function'));
  `);
});

test('a promise passed to use retains its identity and settles only when the test resolves it', t => {
  configuredProject(t, {}, `
    const deferred = Promise.withResolvers();
    const test = base.extend({
      pending: [async ({},use) => use(deferred.promise), {scope:'worker'}],
      copy: async ({pending},use) => use(pending),
    });
    test('consumer', async ({pending, copy}) => {
      expect(pending).toBe(deferred.promise);
      expect(copy).toBe(pending);
      deferred.resolve(42);
      expect(await pending).toBe(42);
    });
    test.setTimeout(1500);
  `);
});

test('worker fixture info excludes the current test while test fixtures receive TestInfo', t => {
  configuredProject(t, {}, `
    const test = base.extend({
      worker: [async ({},use,info) => use(info), {scope:'worker'}],
      current: async ({},use,info) => use(info),
    });
    test('scope', ({worker, current}, info) => {
      expect(Object.keys(worker).sort()).toEqual(['config','parallelIndex','project','workerIndex']);
      expect(worker.project).toBe(info.project);
      expect(current).toBe(info);
    });
  `);
});

test('all-hooks-included fixtures use a fresh scope for each suite hook', t => {
  const { run, cwd } = project(t, `
    import {appendFileSync} from 'node:fs';
    const log = text => appendFileSync('log', text);
    const test = base.extend({
      perHook:[async ({},use) => { log('['); await use(); log(']'); },{auto:'all-hooks-included'}],
      regular:[async ({},use) => { log('('); await use(); log(')'); },{auto:true}],
    });
    test.beforeAll(() => log('start'));
    test.beforeEach(() => log('before'));
    test('body', () => log('test'));
    test.afterEach(() => log('after'));
    test.afterAll(() => log('end'));
  `);
  const r = run();
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(readFileSync(join(cwd, 'log'),'utf8'), '[start][(beforetestafter)][end]');
});

test('worker modifiers run once per suite with their own all-hooks-included fixtures', t => {
  const { run, cwd } = project(t, `
    import {appendFileSync} from 'node:fs';
    const log = text => appendFileSync('log', text);
    const test = base.extend({
      hook:[async ({},use) => { log('['); await use(); log(']'); },{auto:'all-hooks-included'}],
    });
    test.skip(({browserName}) => { log(browserName); return false; });
    test.beforeAll(() => log('start'));
    test('first', () => log('a'));
    test('second', () => log('b'));
    test.afterAll(() => log('end'));
  `);
  const report = run('--workers=1');
  assert.equal(report.code, 0, JSON.stringify(report.results));
  assert.equal(readFileSync(join(cwd, 'log'), 'utf8'), '[chromium][start][a][b][end]');
});

test('a worker skip closes the suite without skipping tests in the next worker profile', t => {
  const { run, cwd } = project(t, `
    import {appendFileSync} from 'node:fs';
    const log = text => appendFileSync('log', text);
    const test = base.extend({mode:['skip', {scope:'worker'}]});
    const enabled = test.extend({mode:'run'});
    test.describe('suite', () => {
      test.skip(({mode}) => mode === 'skip');
      test.beforeAll(() => log('['));
      test.afterAll(() => log(']'));
      test('first', () => log('a'));
      enabled('second', () => log('b'));
      enabled('third', () => log('c'));
    });
  `);
  const report = run('--workers=1');
  assert.equal(report.code, 0, JSON.stringify(report.results));
  assert.deepEqual(report.results.map(r => r.status), ['skipped', 'passed', 'passed']);
  assert.equal(readFileSync(join(cwd, 'log'), 'utf8'), '][bc]');
});

test('abort and exit each report one error when the body and deadline reject together', t => {
  const { run } = project(t, `
    base('abort', () => base.abort('stop'));
    base('exit', async () => { await Promise.resolve(); process.exit(17); });
  `);
  const report = run('--workers=1');
  assert.equal(report.code, 1);
  assert.deepEqual(report.results.map(r => r.errors.map(e => e.message)), [
    ['Test aborted: stop'], ['worker process exited unexpectedly (code=17, signal=null)'],
  ]);
});

test('an unhandled beforeAll rejection blocks later tests and runs suite cleanup once', t => {
  const {run,cwd} = project(t, `
    import {appendFileSync} from 'node:fs';
    base.beforeAll(async()=>{
      Promise.reject(Error('setup rejection'));
      await new Promise(()=>{});
    });
    base.afterAll(()=>appendFileSync('events','cleanup;'));
    base('first',()=>{});
    base('later',()=>{});`);
  const r = run('--workers=1','--timeout=500');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['skipped',-1]]);
  assert.equal(readFileSync(join(cwd,'events'),'utf8'),'cleanup;');
  assert.equal(r.results[0].error.location.line,5);
  assert.deepEqual(r.results[0].errors,[{message:'setup rejection'}]);
});

test('a timed out beforeAll is recorded before its independent fixture releases the hook', t => {
  const {run} = project(t, `
    const test=base.extend({
      pending:[async({},use,info)=>{
        const deferred=Promise.withResolvers();
        await use(deferred.promise);
        deferred.reject(Error('released at '+info.status));
      },{timeout:500}],
    });
    test.beforeAll(async({pending})=>await pending);
    test('never',()=>{});`);
  const r = run('--timeout=300');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors.map(e=>e.message),[
    '"beforeAll" hook timeout of 300ms exceeded.','released at timedOut',
  ]);
});

test('a timed out beforeAll reports a worker fixture rejection during cleanup', t => {
  const {run} = project(t, `
    const test=base.extend({
      pending:[async({},use)=>{
        const deferred=Promise.withResolvers();
        await use(deferred.promise);
        deferred.reject(Error('worker rejected'));
      },{scope:'worker'}],
    });
    test.beforeAll(async({pending})=>await pending);
    test('never',()=>{});`);
  const r = run('--timeout=300');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors.map(e=>e.message),[
    '"beforeAll" hook timeout of 300ms exceeded.','worker rejected',
  ]);
});

test('a timed out body reports a worker fixture rejection during cleanup', t => {
  const { run } = project(t, `
    const test = base.extend({
      pending: [async ({}, use) => {
        const deferred = Promise.withResolvers();
        await use(deferred.promise);
        deferred.reject(Error('worker rejected'));
      }, {scope:'worker'}],
    });
    test('timeout', async ({pending}) => { await pending; });
  `);
  const report = run('--timeout=500');
  assert.equal(report.code, 1);
  assert.equal(report.results[0].status, 'timedOut');
  assert.deepEqual(report.results[0].errors.map(e => e.message), [
    'Test timeout of 500ms exceeded.', 'worker rejected',
  ]);
});

test('configured worker option feeds a dependent worker fixture', (t) => {
  workerOption(t, `
    t1('configured', ({ provisioningRootDir, pluginConfig }) => {
      expect(provisioningRootDir).toBe('/tmp/prov');
      expect(pluginConfig).toBe('/tmp/prov/ok');
    });
  `);
});

test('test.use overrides a configured worker option', (t) => {
  workerOption(t, `
    t1.use({ provisioningRootDir: '/override' });
    t1('override', ({ provisioningRootDir, pluginConfig }) => {
      expect(provisioningRootDir).toBe('/override');
      expect(pluginConfig).toBe('/override/ok');
    });
  `);
});

test('factory wraps a configured worker option', (t) => {
  workerOption(t, `
    const test = t1.extend({
      provisioningRootDir: async ({ provisioningRootDir }, use) => use(provisioningRootDir + '/wrapped'),
    });
    test('wrapped', ({ provisioningRootDir }) => expect(provisioningRootDir).toBe('/tmp/prov/wrapped'));
  `);
});

test('a worker option cannot change the scope of the built-in page fixture', (t) => {
  const { run } = project(t, `
    const test = base.extend({ page: ['', { option: true, scope: 'worker' }] });
    test('conflict', () => {});
  `);
  const { code, results, errors } = run('--workers=1');
  assert.equal(code, 1);
  assert.deepEqual(results, []);
  assert.match(errors[0].message, /Fixture "page" has already been registered as a \{ scope: 'test' \}/);
});

test('built-in option factories wrap configured base layers', (t) => {
  configuredProject(t, { baseURL: 'http://cfg', trace: 'on', browserName: 'webkit' }, `
    const test = base.extend({
      baseURL: [async ({ baseURL }, use) => use(baseURL + '/api'), { option: true }],
      browserName: [async ({ browserName }, use) => use(browserName + '-wrapped'), { scope: 'worker', option: true }],
      trace: [async ({ trace }, use) => use(trace + '-wrapped'), { scope: 'worker', option: true }],
    });
    test('wrapped', ({ baseURL, browserName, trace }) => {
      expect([baseURL, browserName, trace]).toEqual(['http://cfg/api', 'webkit-wrapped', 'on-wrapped']);
    });
  `);
});

test('test.use replaces a non-option worker fixture', (t) => {
  configuredProject(t, {}, `
    const test = base.extend({ wk: ['original', { scope: 'worker' }] });
    test.use({ wk: async ({}, use) => use('override') });
    test('worker', ({ wk }) => expect(wk).toBe('override'));
  `);
});

test('worker fixtures can extend and consume built-in worker options', (t) => {
  configuredProject(t, { launchOptions: { args: ['--x'] }, headless: false, channel: 'chrome' }, `
    const test = base.extend({
      launchOptions: [async ({ launchOptions }, use) => use({ ...launchOptions, slowMo: 1 }), { scope: 'worker' }],
      browserName: [async ({ browserName }, use) => use(browserName), { scope: 'worker' }],
      summary: [async ({ launchOptions, browserName, headless, channel, playwright, trace, screenshot, video }, use) =>
        use([launchOptions, browserName, headless, channel, !!playwright.chromium, trace, screenshot, video]), { scope: 'worker' }],
    });
    test('worker', ({ summary }) => expect(summary).toEqual([
      { args: ['--x'], slowMo: 1 }, 'chromium', false, 'chrome', true, 'off', 'off', 'off'
    ]));
  `);
});

test('configuration replaces only configured factory defaults', (t) => {
  configuredProject(t, { opt: 'fromConfig' }, `
    const defaultValue = async ({}, use) => use('factoryDefault');
    const test = base.extend({
      opt: [defaultValue, { option: true, scope: 'worker' }],
      other: [defaultValue, { option: true, scope: 'worker' }],
    });
    test('defaults', ({ opt, other }) => expect([opt, other]).toEqual(['fromConfig', 'factoryDefault']));
  `);
});

test('test.use factory receives the configured worker option', (t) => {
  workerOption(t, `
    t1.use({ provisioningRootDir: async ({ provisioningRootDir }, use) => use(provisioningRootDir + '/wrapped') });
    t1('wrapped', ({ provisioningRootDir }) => expect(provisioningRootDir).toBe('/tmp/prov/wrapped'));
  `);
});

test('changing a worker option invalidates cached dependent fixtures', (t) => {
  workerOption(t, `
    t1('first', ({ pluginConfig }) => expect(pluginConfig).toBe('/tmp/prov/ok'));
    t1.describe('changed', () => {
      const variant = t1.extend({ provisioningRootDir: '/override' });
      variant('second', ({ provisioningRootDir, pluginConfig }) => {
        expect(provisioningRootDir).toBe('/override');
        expect(pluginConfig).toBe('/override/ok');
      });
    });
  `, 2);
});

test('distinct worker option factories invalidate cached dependencies', (t) => {
  workerOption(t, `
    for (const suffix of ['first', 'second']) {
      t1.describe(suffix, () => {
        const variant = t1.extend({ provisioningRootDir: async ({ provisioningRootDir }, use) => use(provisioningRootDir + '/' + suffix) });
        variant('wrapped', ({ pluginConfig }) => expect(pluginConfig).toBe('/tmp/prov/' + suffix + '/ok'));
      });
    }
  `, 2);
});

test('static extend overrides win over configured built-in and custom options', (t) => {
  const use = { baseURL: 'http://cfg', storageState: 'configured.json', provisioningRootDir: '/tmp/prov' };
  configuredProject(t, use, `
    const t1 = base.extend({ provisioningRootDir: ['', { option: true, scope: 'worker' }] });
    const test = t1.extend({
      baseURL: 'http://override',
      storageState: { cookies: [], origins: [] },
      provisioningRootDir: '/hardcoded',
    });
    test('static', ({ baseURL, storageState, provisioningRootDir }) => {
      expect(baseURL).toBe('http://override');
      expect(storageState).toEqual({ cookies: [], origins: [] });
      expect(provisioningRootDir).toBe('/hardcoded');
    });
  `);
});

test('non-option worker overrides invalidate cached dependent fixtures', (t) => {
  configuredProject(t, {}, `
    const test = base.extend({
      wk: [async ({}, use) => use('orig'), { scope: 'worker' }],
      derived: [async ({ wk }, use) => use(wk + '/derived'), { scope: 'worker' }],
    });
    test('original', ({ wk, derived }) => expect([wk, derived]).toEqual(['orig', 'orig/derived']));
    for (const value of ['override1', 'override2']) {
      test.describe(value, () => {
        const variant = test.extend({ wk: async ({}, use) => use(value) });
        variant('changed', ({ wk, derived }) => expect([wk, derived]).toEqual([value, value + '/derived']));
      });
    }
  `, 3);
});

test('workers cannot depend on test-scoped option values', (t) => {
  const { run } = project(t, `
    const test = base.extend({
      testOpt: ['default', { option: true }],
      wk: [async ({ testOpt }, use) => use(testOpt), { scope: 'worker' }],
    });
    test('invalid', ({ wk }) => {});
  `);
  const { code, errors, results } = run('--workers=1');
  assert.equal(code, 1);
  assert.deepEqual(results, []);
  assert.match(errors[0].message, /worker fixture "wk" cannot depend on a test fixture "testOpt"/);
});

test('falsy configured options survive worker and test defaults', (t) => {
  configuredProject(t, { enabled: false, n: 0, text: '', nullable: null }, `
    const test = base.extend({
      enabled: [true, { option: true, scope: 'worker' }],
      n: [1, { option: true }],
      text: ['default', { option: true, scope: 'worker' }],
      nullable: ['default', { option: true }],
    });
    test('values', ({ enabled, n, text, nullable }) => expect([enabled, n, text, nullable]).toEqual([false, 0, '', null]));
  `);
});

test('nonparallel file keeps nested serial segments in order and retries the failing policy', (t) => {
  const { run } = project(
    t,
    `
    let n=0;
    base('prefix',()=>{n++});
    base.describe.serial('middle',()=>{
      base.describe('retry',()=>{
        base.describe.configure({retries:1});
        base('first',({},info)=>{if(!info.retry){expect(n).toBe(1);throw Error('retry')}n++});
      });
      base('last',()=>expect(n).toBe(1));
    });
    base('suffix',()=>expect(n).toBe(1));
  `,
  );
  const { code, results } = run('--workers=3');
  assert.equal(code, 0, JSON.stringify(results));
  assert.deepEqual(
    results.map((r) => [r.title, r.status]),
    [
      ['prefix', 'passed'],
      ['first', 'failed'],
      ['last', 'skipped'],
      ['first', 'passed'],
      ['suffix', 'passed'],
    ],
  );
  assert.deepEqual(results.map(r => r.parallelIndex), [0,0,-1,0,0]);
  assert.equal(results[2].workerIndex, -1);
  assert.equal(results[2].duration, 0);
});
test('afterAll failure discards the unhealthy slot and late setup unwinds', (t) => {
  const { run } = project(
    t,
    `
    import {writeFileSync,existsSync} from 'node:fs';
    const test=base.extend({late:async({},use)=>{await new Promise(r=>setTimeout(r,150));await use(1);writeFileSync('clean','yes')}});
    test.describe('timeout',()=>{
      test.describe.configure({timeout:60});
      test('late',({late})=>{throw Error('body ran')});
    });
    test.describe('bad',()=>{
      test.afterAll(()=>{throw Error('cleanup failure')});
      test('body',async()=>{await new Promise(r=>setTimeout(r,200));expect(existsSync('clean')).toBe(true)});
    });
    test('fresh',()=>{});
  `,
  );
  const { results } = run();
  assert.deepEqual(
    results.map((r) => r.status),
    ['timedOut', 'failed', 'passed'],
  );
  assert.deepEqual(results[1].errors, [{ message: 'cleanup failure' }]);
  assert.equal(new Set(results.map((r) => r.workerIndex)).size, 3);
});
test('fixture scanner, output directory, duplicate titles, expected failure and symlink safety', (t) => {
  const { run, cwd } = project(
    t,
    `
    const test=base.extend({url:undefined,obj:{name:'OK'}});
    test.describe('one',()=>test('same',({url='http://demo',obj:{name},...rest}={},info)=>{
      console.log('noise');
      expect(url).toBe('http://demo');expect(name).toBe('OK');
      expect(info.outputPath()).toBe(info.outputDir);
      expect(()=>info.snapshotPath('redirect','x')).toThrow(/Symlink/);
    }));
    test.describe('two',()=>test('same',({},info)=>info.fail()));
  `,
  );
  mkdirSync(join(cwd, 'test.spec.ts-snapshots'));
  symlinkSync(cwd, join(cwd, 'test.spec.ts-snapshots/redirect'));
  const { suites, results } = run();
  assert.deepEqual(
    suites[0].suites.map((s) => [s.title, ...s.specs.map((spec) => spec.title)]),
    [
      ['one', 'same'],
      ['two', 'same'],
    ],
  );
  assert.equal(results[0].status, 'passed', JSON.stringify(results));
  assert.equal(results[1].status,'passed');
  assert.deepEqual(results[1].errors,[]);
  assert.equal(suites[0].suites[1].specs[0].tests[0].status,'unexpected');
});
test('zero-argument screenshots, options, animation stability, file ARIA and poll toBeOK', (t) => {
  const { run, cwd } = project(
    t,
    `
    base('snap',async({page})=>{
      let count=0;
      await expect.poll(()=>({ok:()=>++count===2}),{intervals:[1]}).toBeOK();
      expect(count).toBe(2);
      await page.setContent('<button>Pending</button>');
      await page.evaluate(()=>setTimeout(()=>document.querySelector('button').textContent='Ready',100));
      await expect(page.locator('body')).toMatchAriaSnapshot('- button /Read.*/');
      await expect(page.locator('body')).toMatchAriaSnapshot({name:'button.aria.yml'});
      await expect(page).toHaveScreenshot();
      await expect(page).toHaveScreenshot({name:'mask.png',mask:[page.locator('button')],fullPage:true,threshold:0.2,maxDiffPixelRatio:0.01,maxDiffPixels:20});
    });
  `,
  );
  for (const args of [['-u'], []]) {
    const { results, code } = run(...args);
    assert.equal(code, 0, JSON.stringify(results));
  }
  assert.match(readFileSync(join(cwd, 'test.spec.ts-snapshots/button.aria.yml'), 'utf8'), /Ready/);
});
test('screenshots disable animations and require two successive stable frames on comparison', (t) => {
  const { run } = project(
    t,
    `
    import {PNG} from 'pngjs';
    base('stable',async()=>{
      let calls=0;
      const options=[];
      const target={screenshot:async opts=>{
        calls++;
        options.push(opts.animations);
        const image=new PNG({width:2,height:2});
        image.data.fill(255);
        return PNG.sync.write(image);
      }};
      await expect(target).toHaveScreenshot({name:'stable.png',timeout:600});
      expect(options).toEqual(['disabled','disabled']);
      expect(calls).toBe(2);
    });
  `,
  );
  const updated = run('-u');
  const compared = run();
  assert.deepEqual(
    [updated.code, compared.code],
    [0, 0],
    JSON.stringify([updated.results, compared.results]),
  );
});
test('clock marker is configurable in the installed clock realm', { skip: !process.env.MW_CDP_SHIM }, (t) => {
  const { run } = project(
    t,
    `
    base('clock',async({page})=>{
      expect(await page.evaluate(()=>Object.getOwnPropertyDescriptor(globalThis,'__MILLWRIGHT_TIMEWARP_INSTALLED__')?.configurable)).toBe(true);
    });
  `,
  );
  const old = process.env.MW_TIMEWARP_FACTOR;
  process.env.MW_TIMEWARP_FACTOR = '2';
  try {
    const result = run();
    assert.equal(result.code, 0, JSON.stringify(result.results));
  } finally {
    if (old) {
      process.env.MW_TIMEWARP_FACTOR = old;
    } else {
      delete process.env.MW_TIMEWARP_FACTOR;
    }
  }
});
test('project-limited dispatch preserves deferred retries across completion orderings', async () => {
  for (const workers of [2, 3, 4]) {
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < 5; b++) {
        const groups = ['A1','A2','B1'].map(key => ({key,project:key[0],workerLimit:1}));
        const active = new Set();
        const trace = [];
        await schedule({ groups, workers, maxFailures: 0 }, async (job, slot, stop, defer) => {
          const {project,key} = job;
          assert.ok(!active.has(project));
          active.add(project);
          trace.push(key);
          const turns = project === 'A' ? a : b;
          for (let n = 0; n < turns; n++) await Promise.resolve();
          if (key === 'A2') defer({...job,key:'retry'});
          active.delete(project);
          return 0;
        });
        assert.deepEqual(trace, ['A1','B1','A2','retry'], JSON.stringify({workers,a,b}));
      }
    }
  }
});
test('coordinator waits for reclaim and stop does not schedule another job', async (t) => {
  const previous = process.env.MILLWRIGHT_COORDINATOR_URL;
  process.env.MILLWRIGHT_COORDINATOR_URL = 'https://coord.invalid/';
  t.after(() => {
    if (previous) {
      process.env.MILLWRIGHT_COORDINATOR_URL = previous;
    } else {
      delete process.env.MILLWRIGHT_COORDINATOR_URL;
    }
  });
  const routes = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(url, /^https:\/\/coord\.invalid\/v1\//);
    const route = url.split('/').pop();
    routes.push(route);
    if (route === 'claim') {
      assert.equal(JSON.parse(init.body).wait_for_reclaim, true);
    }
    return Response.json({ action: 'stop' });
  });
  await schedule({ groups: [], workers: 1, maxFailures: 0 }, async () => assert.fail('unexpected job'));
  assert.deepEqual(routes, ['register', 'claim']);
});
test('coordinator drain releases adaptive slots that never received admission', (t) => {
  const { cwd } = project(t, '');
  const binary = join(cwd, 'gate.cjs');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {cmd}=JSON.parse(line);
      console.log(JSON.stringify(cmd==='quit'?{ok:true}:{ok:true,target_workers:1,violations:0,active:0,dispatches:0,completions:0}));
    })`,
    { mode: 0o755 },
  );
  const source = `import {schedule} from './src/scheduler.ts';
    globalThis.fetch=async()=>Response.json({action:'done'});
    process.argv.push('--adaptive');
    await schedule({groups:[],workers:3,maxFailures:0},async()=>{throw Error('unexpected')});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, MILLWRIGHT_SCHED: binary, MILLWRIGHT_COORDINATOR_URL: 'https://coord.invalid' },
    timeout: 3000,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || String(child.error));
});
test('SIGTERM shuts down supervised browser and scheduler processes', { timeout: 20000 }, async (t) => {
  const { cwd } = project(
    t,
    `
    base('hold',async({page})=>{
      await page.setContent('<button>Loaded</button>');
      console.log('runner-active');
      await new Promise(()=>{});
    });
  `,
  );
  const child = spawn(process.execPath, [resolve('src/runner.ts'), '--adaptive', 'test.spec.ts'], { cwd });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const active = await Promise.race([
    exited.then(() => false),
    (async () => {
      for await (const line of lines) {
        if (line === 'runner-active') {
          return true;
        }
      }
      return false;
    })(),
  ]);
  assert.equal(active, true);
  const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')
    .trim()
    .split(/\s+/)
    .map(Number);
  assert.ok(children.length >= 2);
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 143);
  for (const pid of children) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('deferred retries use the highest matching count on the latest failure', (t) => {
  const {cwd, run} = project(t, `
    import {appendFileSync} from 'node:fs';
    base('first',({},info)=>{appendFileSync('order','a');throw Error(info.retry?'other':'temporary')});
    base('second',()=>appendFileSync('order','b'));
  `);
  writeFileSync(join(cwd,'playwright.config.mjs'), `export default {retryStrategy:'deferred',retries:[{count:1},{condition:/temporary/g,count:3}]}`);
  const {code,results} = run();
  assert.equal(code,1);
  assert.equal(results.length,3);
  assert.equal(readFileSync(join(cwd,'order'),'utf8'),'aba');
});

test('an idle worker picks up a deferred retry before the active lease ends', async () => {
  const slots = [];
  await schedule({ groups: [{ key: 'first' }], workers: 2, maxFailures: 0 }, async (job, slot, stop, defer) => {
    slots.push(slot);
    if (job.key === 'first') {
      defer({ key: 'retry' });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(slots, [0, 1]);
    }
    return 0;
  });
  assert.deepEqual(slots, [0, 1]);
});

test('two workers run every deferred retry even after the local queue empties', (t) => {
  const { cwd, run } = project(t, `
    base('retry', ({}, info) => {
      if (info.retry < 2) throw Error('temporary');
    });
  `);
  writeFileSync(join(cwd, 'playwright.config.mjs'), `export default {retryStrategy:'deferred', retries:2}`);
  const { code, results } = run('--workers=2');
  assert.deepEqual(results.map(r => r.status), ['failed', 'failed', 'passed']);
  assert.equal(code, 0);
});

test('conditional retries ignore ANSI colors in assertion messages', (t) => {
  const { cwd, run } = project(t, `
    base('colored', ({}, info) => expect(info.retry, 'expected: \\x1b[31mready\\x1b[0m').toBe(1));
  `);
  writeFileSync(join(cwd, 'playwright.config.mjs'), `export default {retries:[{condition:/expected: ready/,count:1}]}`);
  const { results } = run();
  assert.deepEqual(results.map(r => r.status), ['failed', 'passed']);
});

test('pooled browser lists only the calling worker’s contexts', (t) => {
  const { run } = project(t, `
    import {writeFileSync,existsSync} from 'node:fs';
    for (const i of [0,1]) base('context '+i,async ({browser})=>{
      const context = await browser.newContext();
      writeFileSync('ready'+i,'');
      await expect.poll(()=>existsSync('ready'+(1-i))).toBe(true);
      expect(browser.contexts()).toHaveLength(1);
      await context.close();
      expect(browser.contexts()).toHaveLength(0);
    });
  `);
  const { code, results } = run('--workers=2', '--fully-parallel', '--roots=1');
  assert.equal(code, 0, JSON.stringify(results));
});

// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
test('closing a worker browser leaves a concurrent worker on the same root usable', (t) => {
  const { run } = project(t, `
    import {writeFileSync,existsSync} from 'node:fs';
    base('keep', async ({browser, page}) => {
      await page.setContent('<h1>survives</h1>');
      writeFileSync('ready','');
      await expect.poll(()=>existsSync('closed')).toBe(true);
      expect(browser.isConnected()).toBe(true);
      await expect(page.getByRole('heading')).toHaveText('survives');
    });
    base('release', async ({browser, page}) => {
      await expect.poll(()=>existsSync('ready')).toBe(true);
      expect(page.context().browser()).toBe(browser);
      await browser.close();
      expect(browser.isConnected()).toBe(false);
      expect(page.isClosed()).toBe(true);
      writeFileSync('closed','');
    });
  `);
  const { code, results } = run('--workers=2', '--fully-parallel', '--roots=1');
  assert.equal(code, 0, JSON.stringify(results));
  assert.deepEqual(results.map(r => r.status), ['passed', 'passed']);
});
