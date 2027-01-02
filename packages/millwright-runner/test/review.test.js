import {entries, read} from './read.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Supervisor } from '../src/engine.ts';
import { Zip } from '../src/zip.ts';
import Reporter from '../bench/reporter.cjs';

function project(t, files, parent = 'evidence') {
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(resolve(parent,'review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, data] of Object.entries({ 'package.json':'{"type":"module"}', ...files })) {
    const path = resolve(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  return {
    cwd,
    read: (name) => readFileSync(resolve(cwd, name), 'utf8'),
    run(...args) {
      const p = spawnSync(process.execPath, [resolve('src/runner.ts'), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.ok(p.stdout, p.stderr + String(p.error));
      return { ...read(p.stdout), code: p.status };
    },
  };
}
// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('duplicate project labels preserve options, test IDs and filtered report identities', t => {
  const p = project(t, {
    'playwright.config.ts': `export default { projects: [
      {name:'web', use:{locale:'fr'}}, {name:'web', use:{locale:'de'}},
      {name:'web1', use:{locale:'it'}}, {use:{locale:'es'}}, {use:{locale:'pt'}}
    ] }`,
    'a.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      test('same title', ({locale}, info) => {
        appendFileSync('seen', JSON.stringify([info.project.name, locale, info.testId])+'\\n');
      });`,
  });
  const run = (...args) => {
    const r = p.run('--reporter=json', '--workers=1', ...args);
    assert.equal(r.code, 0, JSON.stringify(r.errors));
    return r.suites[0].specs[0].tests.map(item => [item.projectName, item.projectId]);
  };
  const projects = [['web', 'web'], ['web', 'web1'], ['web1', 'web11'], ['', ''], ['', '1']];
  assert.deepEqual(run(), projects);
  assert.deepEqual(run('--project=WEB'), projects.slice(0, 2));
  assert.deepEqual(run('--project=web1'), projects.slice(2, 3));
  const seen = p.read('seen').trim().split('\n').map(JSON.parse);
  assert.deepEqual(seen.map(row => row.slice(0, 2)), [
    ['web','fr'], ['web','de'], ['web1','it'], ['','es'], ['','pt'], ['web','fr'], ['web','de'], ['web1','it'],
  ]);
  assert.equal(new Set(seen.map(row => row[2])).size, 5);
  assert.deepEqual(seen.slice(5), seen.slice(0, 3));
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('unused fixture cycles fail discovery at the repeated override, once per pool', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const one=base.extend({z:0,a:1});
const two=one.extend({z:({z,a},use)=>use(a)});
const test=two.extend({a:({a,z},use)=>use(z)});
test('unrelated',()=>{});
test('again',()=>{});`,
  });
  const r = p.run('--reporter=json', '--grep=unrelated');
  assert.equal(r.code, 1);
  assert.deepEqual(r.results, []);
  assert.deepEqual(r.errors.map(e => e.message), [
    'Fixtures "a" -> "z" -> "a" form a dependency cycle: case.spec.ts:4:16 -> case.spec.ts:3:15 -> case.spec.ts:4:16',
  ]);
  assert.deepEqual(r.errors[0].location, {file:resolve(p.cwd,'case.spec.ts'),line:4,column:16});
});

test('fixture cycles hide internal steps and ignore unreachable overridden layers', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const test=base.extend({z:({a},use)=>use(a),a:[({z},use)=>use(z),{box:true}]});
test('unused',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.errors.map(e => e.message), [
    'Fixtures "z" -> "z" form a dependency cycle: case.spec.ts:2:17 -> case.spec.ts:2:17',
  ]);
  const valid = project(t, {
    'case.spec.ts': `import {test as base,expect} from '@playwright/test';
const test=base.extend({z:({a},use)=>use(a),a:({z},use)=>use(z)}).extend({a:42});
test('resolved',({z})=>expect(z).toBe(42));`,
  });
  assert.equal(valid.run('--reporter=json').code, 0);
});

test('request has no context option dependencies during collection', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const test=base.extend({baseURL:async({request},use)=>use('https://example.com')});
      test('unrelated',()=>{});`,
  });
  assert.equal(p.run('--reporter=json').code,0);
});

test('custom fixtures named after browser-only options can depend on page', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const names='screen contrast forcedColors recordHar recordVideo reducedMotion strictSelectors'.split(' ');
      const test=base.extend(Object.fromEntries(names.map(name=>[name,({page},use)=>use(page)])));
      test('unrelated',()=>{});`,
  });
  assert.equal(p.run('--reporter=json').code,0);
});

test('browser-only keys do not reserve fixture names or supply option flags', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      const names='screen contrast forcedColors recordHar recordVideo reducedMotion strictSelectors'.split(' ');
      const test=base.extend(Object.fromEntries(names.map(name=>[name,[42,{option:false}]])));
      test('custom',({screen})=>expect(screen).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(r.results.map(result=>result.status),['passed']);
});

test('custom test.use fixtures do not leak into browser settings', t => {
  const p = project(t, {
    'case.spec.js': `import {test,expect} from '@playwright/test';
      test.use({reducedMotion:['reduce',{}],recordHar:async({},use)=>use('custom'),
        contextOptions:{reducedMotion:'no-preference'}});
      test('custom',async({page,reducedMotion,recordHar})=>{
        expect([reducedMotion,recordHar]).toEqual(['reduce','custom']);
        expect(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(false);
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.results[0].errors));
});

test('dependency discovery does not recheck raw array values for settings', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      let reads=0;
      const a=[0,1];
      Object.defineProperty(a,1,{get(){return ++reads}});
      const test=base.extend({a,b:[0,{get scope(){
        if(reads>2)throw Error('extra');
        return 'test';
      }}]});
      test('valid',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
});

test('a configured non-option fails the selected worker group before hooks or bodies', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'bad',use:{unknown:true,headless:true,item:2}},{name:'ok'}
    ]};`,
    'case.spec.ts': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const test=base.extend({item:async({},use)=>use(1)});
      base.beforeAll(({},info)=>appendFileSync('seen',info.project.name+' hook;'));
      base('first',({},info)=>appendFileSync('seen',info.project.name+' first;'));
      test('second',({},info)=>appendFileSync('seen',info.project.name+' second;'));`,
  });
  const list = spawnSync(process.execPath,[resolve('src/runner.ts'),'--list'],{cwd:p.cwd,encoding:'utf8'});
  assert.equal(list.status,0,list.stderr);
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.errors,[]);
  assert.deepEqual(r.results.map(a=>[a.project.name,a.title,a.status,a.workerIndex,a.parallelIndex]),[
    ['bad','first','failed',-1,-1],['bad','second','skipped',-1,-1],
    ['ok','first','passed',1,0],['ok','second','passed',1,0],
  ]);
  assert.deepEqual(r.results.slice(0,2).map(a=>a.duration),[0,0]);
  assert.deepEqual(r.results.flatMap(a=>a.errors.map(e=>e.message)),[
    'project#bad:1:1: Fixture "item" cannot be overridden in the configuration "use" section. Only fixtures registered with { option: true } can be set in the config.',
  ]);
  assert.equal(p.read('seen'),'ok hook;ok first;ok second;');
  const filtered = p.run('--project=bad','--grep=first','--reporter=json');
  assert.equal(filtered.code,0);
  assert.deepEqual(filtered.results.map(a=>a.status),['passed']);
});

test('global use getters run before project option getters', t => {
  const p = project(t, {
    'playwright.config.ts': `let ready=false;
      export default {use:{get locale(){ready=true;return 'fr'}},projects:[{
        name:'web',use:{get timezoneId(){if(!ready)throw Error('wrong order');return 'UTC'}}
      }]};`,
    'case.spec.js': `import {test,expect} from '@playwright/test';
      test('valid',({locale,timezoneId})=>expect([locale,timezoneId]).toEqual(['fr','UTC']));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(r.results.map(a=>a.status),['passed']);
});

test('undefined project options neither register a key nor erase an inherited setting', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{locale:'fr'},projects:[
      {name:'web',use:{item:undefined,locale:undefined}}
    ]};`,
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      const test=base.extend({item:1});
      test('valid',({item,locale})=>expect([item,locale]).toEqual([1,'fr']));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.results[0].errors));
  const inherited = project(t, {
    'playwright.config.ts': `export default {use:{item:undefined},projects:[{name:'web'}]};`,
    'case.spec.js': `import {test as base} from '@playwright/test';
      base.extend({item:1})('invalid',()=>{});`,
  });
  const bad = inherited.run('--reporter=json');
  assert.equal(bad.code,1);
  assert.match(bad.results[0].errors[0].message,/project#web:1:1: Fixture "item" cannot be overridden/);
});

test('invalid project fixture configuration retries the group and honors max failures', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{foo:2}};`,
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({foo:1});
      test('first',()=>{});test('second',()=>{});`,
  });
  const r = p.run('--retries=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry,a.workerIndex]),[
    ['first','failed',0,-1],['second','skipped',0,-1],
    ['first','failed',1,-1],['second','skipped',1,-1],
  ]);
  const capped = p.run('--max-failures=1','--reporter=json');
  assert.deepEqual(capped.results.map(a=>[a.title,a.status]),[['first','failed']]);
});

test('a helper applying test.use once fails only the inconsistent worker group', t => {
  const p = project(t, {
    'helper.ts': `import {test as base} from '@playwright/test';
      export const test=base.extend({foo:[async({},use)=>use('base'),{scope:'worker'}]});
      test.use({foo:'foo'});`,
    ...Object.fromEntries(['a','b','c','d'].map(name=>[name+'.spec.ts',
      `import {test} from './helper';
       test('${name}',({foo})=>console.log('body '+foo));`])),
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[
    ['a','passed',0],['b','passed',1],['c','failed',-1],['d','passed',2],
  ]);
  assert.deepEqual(r.results[2].stdout,[]);
  assert.deepEqual(r.results[2].errors,[{message:[
    'Playwright detected inconsistent test.use() options.',
    'Most common mistakes that lead to this issue:',
    '  - Calling test.use() outside of the test file, for example in a common helper.',
    '  - One test file imports from another test file.',
  ].join('\n')}]);
});

test('repeated test.use registrations distinguish worker pools even after an option reset', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{foo:'cfg'}};`,
    'helper.ts': `import {test as base} from '@playwright/test';
      export const test=base.extend({foo:['a',{scope:'worker',option:true}]});`,
    'a.spec.ts': `import {test} from './helper';import {expect} from '@playwright/test';
      test.use({foo:'x'});test.use({foo:undefined});
      test('a',({foo})=>expect(foo).toBe('cfg'));`,
    'b.spec.ts': `import {test} from './helper';import {expect} from '@playwright/test';
      test.use({foo:'a'});
      test('b',({foo})=>expect(foo).toBe('a'));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[['a','passed',0],['b','passed',1]]);
});

test('test.use in beforeAll reports the invalid call at the hook source', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
test.beforeAll(()=>{
  test.use({});
});
test('a',()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  const {error} = r.results[0];
  assert.match(error.message,/Playwright Test did not expect test\.use\(\) to be called here\./);
  assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.ts'),line:3,column:8});
});

test('a test.use factory can wrap the preceding test.use registration', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      const test=base.extend({foo:['base',{scope:'worker',option:true}]});
      test.use({foo:'first'});
      test.use({foo:({foo},use)=>use(foo+' next')});
      test('case',({foo})=>expect(foo).toBe('first next'));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.results[0].errors));
});

test('a new test.use tuple replaces the prior timeout and title while a plain factory inherits them', t => {
  const p = project(t, {
    'case.spec.js': `import {test} from '@playwright/test';
      test.use({foo:['x',{scope:'test',timeout:50,title:'old'}],bar:['y',{scope:'test',timeout:50,title:'prior'}]});
      test.use({foo:[async({},use)=>new Promise(()=>{}),{scope:'test'}],bar:async({},use)=>new Promise(()=>{})});
      test('tuple',({foo})=>{});
      test('plain',({bar})=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json','--timeout=300');
  assert.deepEqual(r.results.map(a=>a.status),['timedOut','timedOut']);
  assert.deepEqual(r.results.map(a=>a.errors[0].message),[
    'Test timeout of 300ms exceeded while setting up "foo".',
    'Fixture "prior" timeout of 50ms exceeded during setup.',
  ]);
});

test('a setup deadline reports the active fixture timeout after test.setTimeout', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const test=base.extend({foo:[async({},use)=>{test.setTimeout(100);await new Promise(()=>{})},{timeout:0}]});
      test('case',({foo})=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=300');
  assert.equal(r.results[0].errors[0].message,'Fixture "foo" timeout of 100ms exceeded during setup.');
  assert.equal(r.results[0].status,'timedOut');
});

test('a fixture timeout in afterEach preserves the primary failure and both errors', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const test=base.extend({foo:[async({},use)=>new Promise(()=>{}),{timeout:50}]});
      test.afterEach(({foo})=>{});
      test('case',()=>{throw Error('primary')});`,
  });
  const r = p.run('--reporter=json','--timeout=300');
  assert.equal(r.results[0].status,'failed');
  assert.deepEqual(r.results[0].errors.map(e=>e.message),['primary','Fixture "foo" timeout of 50ms exceeded during setup.']);
});

test('worker pool identity resolves option resets at discovery and again with project settings', t => {
  const source = `import {test as base,expect} from '@playwright/test';
    const t=base.extend({foo:['a',{scope:'worker',option:true}]});
    const first=t.extend({foo:'a'});
    const reset=t.extend({foo:undefined});
    first('first',({foo})=>expect(foo).toBe('a'));
    reset('reset',({foo})=>expect(foo).toBe('a'));`;
  for (const configured of [false,true]) {
    const p = project(t, {
      'playwright.config.ts': configured ? `export default {use:{foo:'cfg'}};` : `export default {};`,
      'case.spec.js': source,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[
      ['passed',0],configured ? ['failed',-1] : ['passed',0],
    ]);
    if (configured) assert.match(r.results[1].errors[0].message,/inconsistent test.use\(\) options/);
  }
});

test('worker-only option resets reuse an equivalent explicitly supplied worker value', t => {
  for (const value of ['a','cfg']) {
    const p = project(t, {
      'playwright.config.ts': value === 'cfg' ? `export default {use:{foo:'cfg'}};` : `export default {};`,
      'case.spec.js': `import {test as base,expect} from '@playwright/test';
        const t=base.extend({foo:['a',{scope:'worker',option:true}]});
        const first=t.extend({foo:'${value}'});
        const reset=t.extend({foo:process.env.TEST_WORKER_INDEX?undefined:'${value}'});
        first('first',({foo})=>expect(foo).toBe('${value}'));
        reset('reset',({foo})=>expect(foo).toBe('${value}'));`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['passed',0],['passed',0]]);
  }
});

test('a worker profile change within a group fails before the mismatched body', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const first=base.extend({foo:['a',{scope:'worker'}]});
      const second=base.extend({foo:[process.env.TEST_WORKER_INDEX?'b':'a',{scope:'worker'}]});
      first('first',({foo})=>{});
      second('second',({foo})=>{});
      first('last',({foo})=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[
    ['first','passed',0],['second','failed',-1],['last','skipped',-1],
  ]);
  assert.match(r.results[1].errors[0].message,/Playwright detected inconsistent test.use\(\) options/);
});

test('a pool mismatch retries the entire serial suite including the passed prefix', t => {
  for (const strategy of ['immediate','isolated','deferred']) {
    const p = project(t, {
      'playwright.config.ts': `export default {retryStrategy:'${strategy}'};`,
      'case.spec.js': `import {test as base} from '@playwright/test';
        base.describe.configure({mode:'serial',retries:1});
        const first=base.extend({foo:['a',{scope:'worker'}]});
        const second=base.extend({foo:[process.env.TEST_WORKER_INDEX==='0'?'b':'a',{scope:'worker'}]});
        first('first',({foo})=>{});
        second('second',({foo})=>{});
        first('last',({foo})=>{});`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.equal(r.code,0);
    assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex,a.retry]),[
      ['first','passed',0,0],['second','failed',-1,0],['last','skipped',-1,0],
      ['first','passed',1,1],['second','passed',1,1],['last','passed',1,1],
    ]);
  }
});

test('repeated serial pool mismatches report failures in dispatch order and execute in declaration order', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      base.describe.configure({mode:'serial',retries:1});
      for(const [title,index] of [['A','-1'],['B','1'],['C','0']]){
        const test=base.extend({foo:[process.env.TEST_WORKER_INDEX===index?'b':'a',{scope:'worker'}]});
        test(title,({foo})=>{});
      }`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex,a.retry]),[
    ['A','passed',0,0],['B','passed',0,0],['C','failed',-1,0],
    ['A','passed',1,1],['C','failed',-1,1],['B','skipped',-1,1],
  ]);
});

test('an ordinary serial failure rebuilds dispatch order before the next mismatch', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      base.describe.configure({mode:'serial',retries:2});
      for(const [title,index] of [['A','-1'],['B','2'],['C','0']]){
        const test=base.extend({foo:[process.env.TEST_WORKER_INDEX===index?'b':'a',{scope:'worker'}]});
        test(title,({foo},info)=>{if(title==='A' && info.retry===1)throw Error('ordinary')});
      }`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.filter(a=>a.retry===2).map(a=>[a.title,a.status]),[
    ['A','passed'],['B','failed'],['C','skipped'],
  ]);
});

test('a pool mismatch during a serial retry preserves attempts for tests outside the suite', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const first=base.extend({foo:['a',{scope:'worker'}]});
      const second=base.extend({foo:[process.env.TEST_WORKER_INDEX==='1'?'b':'a',{scope:'worker'}]});
      base.describe.serial('s',()=>{
        first('A',({foo},info)=>{if(!info.retry)throw Error('fail')});
        second('B',({foo})=>{});
      });
      first('C',({foo})=>{});`,
  });
  const r = p.run('--workers=1','--retries=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
    ['A','failed',0],['B','skipped',0],['A','passed',1],
    ['C','failed',0],['B','skipped',1],['C','passed',1],
  ]);
  assert.equal(r.code,0);
});

test('an explicit skip on retry reports a flaky test and keeps its annotation', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test('case',({},info)=>{
        if(!info.retry)throw Error('first');
        test.skip(true,'not now');
      });`,
  });
  const r = p.run('--workers=1','--retries=1','--reporter=json');
  assert.equal(r.code,0);
  const row = r.suites[0].specs[0].tests[0];
  assert.deepEqual(row.results.map(a=>a.status),['failed','skipped']);
  assert.equal(row.status,'flaky');
  assert.equal(row.annotations[0].description,'not now');
  assert.equal(r.stats.flaky,1);
  assert.equal(r.stats.unexpected,0);
});

test('a skipped final serial retry cannot erase a failure or unblock dependent projects', t => {
  for (const retryStrategy of ['immediate','isolated']) {
    const p = project(t, {
      'playwright.config.js': `export default {workers:1,retryStrategy:'${retryStrategy}',projects:[
        {name:'first',testMatch:'a.spec.ts'},
        {name:'dependent',testMatch:'b.spec.ts',dependencies:['first']}
      ]};`,
      'a.spec.ts': `import {test} from '@playwright/test';
        test.describe.configure({mode:'serial',retries:2});
        test('a',({},info)=>{if(info.retry===1)throw Error('on retry')});
        test.describe('inner',()=>{
          test.describe.configure({retries:1});
          test('b',()=>{throw Error('always')});
        });`,
      'b.spec.ts': `import {test} from '@playwright/test';test('dependent',()=>{});`,
    });
    const r = p.run('--reporter=json');
    assert.equal(r.code,1);
    assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
      ['a','passed',0],['b','failed',0],['a','failed',1],['b','skipped',1],['a','passed',2],
    ]);
    assert.equal(r.stats.unexpected,1);
    assert.equal(r.stats.skipped,1);
    assert.equal(r.stats.flaky,1);
  }
});

test('an unresolved failure reaches max failures on its final workerless skip', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.describe.serial('outer',()=>{
        test.describe.configure({retries:2});
        test('a',({},info)=>{if(info.retry===1)throw Error('on retry')});
        test.describe('inner',()=>{
          test.describe.configure({retries:1});
          test('b',()=>{throw Error('always')});
        });
      });
      test('c',()=>{});`,
  });
  const r = p.run('--workers=1','--max-failures=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
    ['a','passed',0],['b','failed',0],['a','failed',1],['b','skipped',1],
  ]);
  assert.equal(r.stats.unexpected,1);
  assert.equal(r.stats.skipped,1);
  assert.equal(r.stats.flaky,1);
});

test('retry outcomes use the latest expected status even after a workerless skip', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.describe.configure({mode:'serial',retries:3});
      test('a',({},info)=>{if(info.retry===2)throw Error('on second retry')});
      test.describe('inner',()=>{
        test.describe.configure({retries:2});
        test('b',({},info)=>{
          if(!info.retry)throw Error('initial');
          test.fail();
        });
      });`,
  });
  const r = p.run('--workers=1','--max-failures=1','--reporter=json');
  assert.equal(r.code,0);
  assert.equal(r.stats.flaky,2);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
    ['a','passed',0],['b','failed',0],['a','passed',1],['b','passed',1],
    ['a','failed',2],['b','skipped',2],['a','passed',3],
  ]);
});

test('an unexpected pass on the last retry can make an earlier failure expected', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test('switch',({},info)=>{if(!info.retry)throw Error('initial');test.fail()});
      test('next',()=>{});`,
  });
  const r = p.run('--workers=1','--retries=1','--max-failures=1','--reporter=json');
  assert.equal(r.code,0);
  assert.equal(r.stats.flaky,1);
  assert.equal(r.stats.expected,1);
});

test('a pool failure on a skipped test retains its expectation for the workerless retry', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const first=base.extend({foo:['a',{scope:'worker'}]});
      const second=base.extend({foo:[process.env.TEST_WORKER_INDEX?'b':'a',{scope:'worker'}]});
      first('a',()=>{});
      second.skip('b',()=>{});`,
  });
  const r = p.run('--workers=1','--retries=1','--reporter=json');
  assert.equal(r.code,0);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[
    ['a','passed',0],['b','failed',-1],['b','skipped',-1],
  ]);
  assert.equal(r.suites[0].specs[1].tests[0].expectedStatus,'skipped');
  assert.equal(r.stats.flaky,1);
});

test('a pool failure on retry preserves a worker-reported expected failure', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const first=base.extend({foo:['a',{scope:'worker'}]});
      const second=base.extend({foo:[process.env.TEST_WORKER_INDEX==='1'?'b':'a',{scope:'worker'}]});
      base.describe.configure({mode:'serial',retries:1});
      first('p',()=>{});
      second('a',()=>{second.fail();throw Error('expected')});
      base.describe('inner',()=>{
        base.describe.configure({retries:0});
        first('b',()=>{throw Error('initial')});
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.stats.unexpected,1);
  assert.equal(r.suites[0].specs[1].tests[0].expectedStatus,'failed');
  assert.equal(JSON.parse(p.read('test-results/.last-run.json')).failedTests.length,1);
});

test('a setup failure leaves unstarted test.fail declarations at the initial expectation', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.beforeAll(()=>{throw Error('setup')});
      test('a',()=>{});test.skip('b',()=>{});test.fail('c',()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.suites[0].specs.map(s=>s.tests[0].expectedStatus),['passed','skipped','passed']);
});

test('a workerless serial skip preserves the last explicit skip and its annotation', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.describe.configure({mode:'serial',retries:3});
      test('a',({},info)=>{if(info.retry===2)throw Error('on second retry')});
      test.describe('inner',()=>{
        test.describe.configure({retries:2});
        test('b',({},info)=>{
          if(!info.retry)throw Error('initial');
          test.skip(true,'skipped on retry');
        });
      });
      test('c',({},info)=>{if(info.retry===1)throw Error('first retry')});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  const b = r.suites[0].suites[0].specs[0].tests[0];
  assert.deepEqual(b.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['skipped',1],['skipped',-1]]);
  assert.equal(b.expectedStatus,'skipped');
  assert.equal(b.annotations[0].description,'skipped on retry');
  assert.equal(r.stats.flaky,3);
  assert.equal(r.code,0);
});

test('fail-on-flaky-tests fails the final run without consuming max failures', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test('a',({},info)=>{if(!info.retry)throw Error('flaky')});
      test('b',()=>{});`,
  });
  const r = p.run('--reporter=json','--retries=1','--fail-on-flaky-tests','--max-failures=1');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.title,a.status]),[['a','failed'],['a','passed'],['b','passed']]);
  assert.equal(r.stats.flaky,1);
  assert.equal(r.stats.unexpected,0);
});

test('beforeAll failures skip siblings without a worker and retry only eligible tests together', t => {
  for (const retryStrategy of ['isolated','immediate']) {
    const p = project(t, {
      'playwright.config.js': `export default {retryStrategy:'${retryStrategy}',retries:1,workers:1};`,
      'case.spec.ts': `import {test} from '@playwright/test';
        test.beforeAll(({},info)=>{if(!info.retry)throw Error('setup')});
        test('a',()=>{});
        test.describe('inner',()=>{
          test.describe.configure({retries:0});
          test('b',()=>{throw Error('must not run')});
        });
        test('c',()=>{});`,
    });
    const r = p.run('--reporter=json');
    assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry,a.workerIndex]),[
      ['a','failed',0,0],['b','skipped',0,-1],['c','skipped',0,-1],
      ['a','passed',1,1],['c','passed',1,1],
    ]);
    assert.equal(r.code,0);
    assert.equal(r.stats.flaky,1);
    assert.equal(r.stats.expected,1);
  }
});

test('every failed beforeAll attempt includes the skipped sibling in the dot report', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.beforeAll(()=>{throw Error('setup')});
      test('a',()=>{});
      test('b',()=>{});`,
  });
  const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=dot','--retries=2'],{
    cwd:p.cwd, encoding:'utf8', timeout:20000,
  });
  assert.equal(r.status,1);
  assert.match(r.stdout,/×°×°F°/);
  assert.match(r.stdout,/1 failed/);
  assert.match(r.stdout,/1 did not run/);
});

test('deferred retries keep every failure in a file when the remaining group shrinks', t => {
  const p = project(t, {
    'playwright.config.js': `export default {retryStrategy:'deferred',retries:1,workers:1};`,
    'case.spec.ts': `import {test} from '@playwright/test';
      for(const name of ['a','b','c'])test(name,({},info)=>{if(!info.retry)throw Error(name)});`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
    ['a','failed',0],['b','failed',0],['c','failed',0],
    ['a','passed',1],['b','passed',1],['c','passed',1],
  ]);
  assert.equal(r.code,0);
});

test('isolated retries keep later tests separate from a fatal serial pool mismatch', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {retryStrategy:'isolated',retries:1};`,
    'case.spec.js': `import {test as base} from '@playwright/test';
      const first=base.extend({foo:['a',{scope:'worker'}]});
      const second=base.extend({foo:[process.env.TEST_WORKER_INDEX==='1'?'b':'a',{scope:'worker'}]});
      base.describe.serial('s',()=>{
        first('A',({foo},info)=>{if(!info.retry)throw Error('fail')});
        second('B',({foo})=>{});
      });
      first('C',({foo})=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.retry]),[
    ['A','failed',0],['B','skipped',0],['C','passed',0],['A','passed',1],['B','failed',1],
  ]);
  assert.equal(r.code,1);
});

test('isolated retries run in one worker after the original parallel attempts', t => {
  const spec = name => `import {test} from '@playwright/test';
    test('${name}',({},info)=>{if(!info.retry)throw Error('retry')});`;
  const p = project(t, {
    'playwright.config.ts': `export default {retryStrategy:'isolated',retries:1,workers:2};`,
    'a.spec.ts': spec('first'),
    'b.spec.ts': spec('second'),
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0);
  assert.deepEqual(r.results.map(a=>a.retry),[0,0,1,1]);
  assert.equal(new Set(r.results.slice(0,2).map(a=>a.workerIndex)).size,2);
  assert.equal(new Set(r.results.slice(2).map(a=>a.workerIndex)).size,1);
});

test('isolated retries prefer a compatible worker then the first free slot', t => {
  for (const bothFail of [false,true]) {
    const p = project(t, {
      'playwright.config.js': `export default {retryStrategy:'isolated',retries:1,workers:2,
        reporter:[['./reporter.cjs'],['json']]};`,
      'reporter.cjs': `module.exports=class {
        onTestEnd(test){if(test.title==='a')require('node:fs').writeFileSync('done','')}
      }`,
      'a.spec.js': `import {test} from '@playwright/test';
        test('a',({},info)=>{if(!info.retry)throw Error('retry')});`,
      'b.spec.js': `import {test} from '@playwright/test';
        import {existsSync} from 'node:fs';
        import {setImmediate} from 'node:timers/promises';
        test('b',async({},info)=>{
          if(info.retry)return;
          while(!existsSync('done'))await setImmediate();
          if(${bothFail})throw Error('retry');
        });`,
    });
    const r = p.run();
    assert.equal(r.code,0);
    assert.deepEqual(r.results.filter(a=>a.retry).map(a=>[a.title,a.workerIndex,a.parallelIndex]),
      bothFail ? [['a',2,0],['b',2,0]] : [['a',1,1]]);
  }
});

test('isolated retries retire redundant workers only when a worker completes a group', t => {
  const spec = (name,prior) => `import {test} from '@playwright/test';
    import {existsSync} from 'node:fs';
    import {setImmediate} from 'node:timers/promises';
    test('${name}',async({},info)=>{
      if(info.retry)return;
      ${prior ? `while(!existsSync('${prior}'))await setImmediate();` : ''}
      if('${name}'==='b')throw Error('retry');
    });`;
  for (const skipped of [false,true]) {
    const files = {
      'playwright.config.js': `export default {retryStrategy:'isolated',retries:1,workers:4,
        reporter:[['./reporter.cjs'],['json']]};`,
      'reporter.cjs': `module.exports=class {
        onTestEnd(test){require('node:fs').writeFileSync(test.title,'')}
      }`,
      'a.spec.js': spec('a',skipped ? 'd' : undefined),
      'b.spec.js': spec('b','a'),
      'c.spec.js': spec('c','b'),
    };
    if (skipped) files['d.spec.js'] = `import {test} from '@playwright/test';
      test.describe.skip('s',()=>{test('d',()=>{})});`;
    const r = project(t,files).run();
    assert.equal(r.code,0);
    assert.deepEqual(r.results.filter(a=>a.retry).map(a=>[a.title,a.workerIndex,a.parallelIndex]),
      skipped ? [['b',0,0]] : [['b',2,2]]);
  }
});

test('an all-skipped remainder after a failure keeps the compatible retry slot', t => {
  const spec = (name,prior) => `import {test} from '@playwright/test';
    import {existsSync} from 'node:fs';
    import {setImmediate} from 'node:timers/promises';
    test('${name}',async({},info)=>{
      if(info.retry)return;
      while(!existsSync('${prior}'))await setImmediate();
      if('${name}'==='c')throw Error('retry');
    });`;
  const p = project(t, {
    'playwright.config.js': `export default {retryStrategy:'isolated',retries:1,workers:4,
      reporter:[['./reporter.cjs'],['json']]};`,
    'reporter.cjs': `module.exports=class {
      onTestEnd(test){require('node:fs').writeFileSync(test.title,'')}
    }`,
    'a.spec.js': `import {test} from '@playwright/test';
      test.describe.configure({retries:0});
      test('a',()=>{throw Error('a')});
      test.skip('skip',()=>{});`,
    'b.spec.js': spec('b','skip'),
    'c.spec.js': spec('c','b'),
    'd.spec.js': spec('d','c'),
  });
  const r = p.run();
  assert.equal(r.code,1);
  assert.deepEqual(r.results.filter(a=>a.retry).map(a=>[a.title,a.workerIndex,a.parallelIndex]),[['c',1,1]]);
});

test('a fatal pool mismatch tears down worker fixtures without entering remaining suite hooks', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const shared=base.extend({late:[async({},use)=>{
        await use();appendFileSync('events','worker;');
      },{scope:'worker'}]});
      const first=shared.extend({foo:['a',{scope:'worker'}]});
      const second=shared.extend({foo:[process.env.TEST_WORKER_INDEX?'b':'a',{scope:'worker'}]});
      base.beforeAll(()=>appendFileSync('events','before;'));
      base.afterAll(()=>{appendFileSync('events','after;');throw Error('unexpected afterAll')});
      first('first',({late})=>{});
      second('second',()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.results[1].errors[0].message,/inconsistent test.use\(\) options/);
  assert.equal(p.read('events'),'before;worker;');
  assert.deepEqual(r.errors,[]);
});

test('worker teardown failures include the last ten test locations without failing those tests', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {name:'web'};`,
    'case.spec.js': `import {test as base} from '@playwright/test';
const test=base.extend({late:[async({},use)=>{await use();await new Promise(()=>{})},{scope:'worker'}]});
test.describe('suite',()=>{
for(let i=0;i<12;i++) test('case'+i,({late})=>{});
});`,
  });
  const r = p.run('--timeout=400','--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>a.status),Array(12).fill('passed'));
  const message = [
    'Fixture "late" timeout of 400ms exceeded during teardown.','',
    'Failed worker ran 12 tests, last 10 tests were:',
    ...Array.from({length:10},(_,i)=>`[web] › case.spec.js:4:23 › suite › case${i+2}`),
  ].join('\n');
  assert.deepEqual(r.errors.map(e=>e.message),[message]);
  assert.ok(r.errors[0].stack.includes(message));
});

test('worker history omits inherited skips that need no suite cleanup', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
const test=base.extend({late:[async({},use)=>{await use();throw Error('late failure')},{scope:'worker'}]});
test.beforeAll(({late})=>test.skip());
for(const title of ['first','middle','last'])test(title,()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>a.status),['skipped','skipped','skipped']);
  assert.match(r.errors[0].message,/Failed worker ran 2 tests:\ncase.spec.js:4:46 › first\ncase.spec.js:4:46 › last$/);
});

test('exhausting shared teardown time skips dependent cleanup but preserves separate budgets', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const log=name=>appendFileSync('seen',name+';');
      const test=base.extend({
        outer:[async({},use)=>{await use();log('own')},{timeout:2000}],
        inner:async({outer},use)=>{await use();log('shared')},
        hung:async({inner},use)=>{await use();log('hung');await new Promise(()=>{})},
      });
      test('case',({hung})=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=300');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors,[{message:'Tearing down "hung" exceeded the test timeout of 300ms.'}]);
  assert.equal(p.read('seen'),'hung;own;');
});

test('a failed beforeAll runs the remaining hooks in that suite before blocking siblings', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.beforeAll(()=>{throw Error('initial')});
      test.beforeAll(({},info)=>{throw Error('later '+info.status+':'+info.errors.length)});
      test.describe('inner',()=>{
        test.beforeAll(()=>{throw Error('inner')});
        test('first',()=>{});
        test('second',()=>{});
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['skipped',-1]]);
  assert.deepEqual(r.results[0].errors.map(e=>e.message),['initial','later failed:1']);
});

test('beforeEach failures continue nested hooks and a skip stops setup but permits cleanup', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const note=s=>appendFileSync('events',s+';');
      test.beforeEach(({},info)=>{
        if(info.title==='skip')test.skip();
        throw Error('first');
      });
      test.beforeEach(({},info)=>{throw Error('second '+info.status)});
      test.describe('inner',()=>{
        test.beforeEach(()=>note('inner'));
        test.afterEach(()=>note('cleanup'));
        test('fail',()=>note('body'));
        test('skip',()=>note('body'));
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>a.status),['failed','skipped']);
  assert.deepEqual(r.results[0].errors.map(e=>e.message),['first','second failed']);
  assert.equal(p.read('events'),'inner;cleanup;cleanup;');
});

test('soft errors during beforeAll fixture teardown fail the test without blocking the suite', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base,expect} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const test=base.extend({item:async({},use,info)=>{
        await use(1);
        if(!info.workerIndex)expect.soft(1).toBe(2);
      }});
      test.beforeAll(({item})=>{});
      test('first',()=>appendFileSync('events','first;'));
      test('second',()=>appendFileSync('events','second;'));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['passed',1]]);
  assert.equal(p.read('events'),'first;second;');
});

test('a failed fixture cannot be set up again to turn a hook failure into an expected failure', t => {
  for (const [kind,scope] of [['beforeEach','test'],['beforeAll','worker']]) {
    const p = project(t, {
      'case.spec.ts': `import {test as base} from '@playwright/test';
        import {appendFileSync} from 'node:fs';
        const note=s=>appendFileSync('events',s+';');
        let calls=0;
        const test=base.extend({
          bad:[async({},use)=>{note('setup');if(!calls++)throw Error('setup');await use(1)},{scope:'${scope}'}],
          dep:async({bad},use)=>{note('dep');await use(bad)},
          other:async({},use)=>{note('other');await use(2)},
        });
        test.${kind}(({bad})=>{});
        test.${kind}(({dep,other})=>test.fail());
        test.${kind}(()=>note('later'));
        test.afterEach(({bad})=>note('after'));
        test('first',()=>note('body'));`,
    });
    const r = p.run('--reporter=json');
    assert.equal(r.code,1);
    assert.deepEqual(r.results[0].errors,[{message:'setup'}]);
    assert.equal(p.read('events'),'setup;other;later;');
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('fixture diagnostics point to the declaration inside a registration helper', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
import {register} from './helper';
register(test);`,
    'helper.ts': `export function register(test){
  test('bad',({missing})=>{});
}`,
  });
  const r = p.run('--reporter=json','--list');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/unknown parameter "missing"/);
  assert.deepEqual(r.errors[0].location,{file:resolve(p.cwd,'helper.ts'),line:2,column:3});
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('long snapshot baselines fit without appending temporary suffixes to their names', t => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('long',()=>expect('body').toMatchSnapshot('a'.repeat(210)+'.txt'));`,
  });
  const r = p.run('--reporter=json','--update-snapshots');
  assert.equal(r.code,0,JSON.stringify(r.results[0]?.errors));
  assert.equal(p.read(`case.spec.ts-snapshots/${'a'.repeat(210)}-${process.platform}.txt`),'body');
});

test('snapshot option names and anonymous buffers use their own baseline paths', t => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('data',()=>{
        expect('text').toMatchSnapshot({name:['dir_one','x.txt']});
        expect(Buffer.from('hello')).toMatchSnapshot();
      });`,
  });
  const r = p.run('--reporter=json','--update-snapshots');
  assert.equal(r.code,0,JSON.stringify(r.results[0]?.errors));
  assert.equal(p.read(`case.spec.ts-snapshots/dir_one/x-${process.platform}.txt`),'text');
  assert.equal(p.read(`case.spec.ts-snapshots/data-1-${process.platform}.dat`),'hello');
});

test('sanitized snapshot names keep separate failure evidence even after path previews', t => {
  const p = project(t, {
    'package.json':'{}',
    [`case.spec.ts-snapshots/a-b-${process.platform}.txt`]:'baseline',
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('clash',({},info)=>{
        info.snapshotPath('a_b.txt');
        expect.soft('first').toMatchSnapshot('a_b.txt');
        info.snapshotPath('a-b.txt');
        expect.soft('second').toMatchSnapshot('a-b.txt');
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.results[0].errors.length,2);
  assert.equal(p.read('test-results/case-clash/a-b-actual.txt'),'first');
  assert.equal(p.read('test-results/case-clash/a-b-1-actual.txt'),'second');
});

test('only selected project output is cleared before discovery and never during listing', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'api',outputDir:'other'}, {name:'api1',outputDir:'similar'}, {name:'api[1]',outputDir:'chosen'}
    ]};`,
    'chosen/old.txt':'stale',
    'similar/old.txt':'similar',
    'other/old.txt':'other',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {existsSync} from 'node:fs';
      const stale=existsSync('chosen/old.txt');
      test('first',()=>expect(stale).toBe(false));`,
  });
  const run = (...args) => p.run('--project=api[1]','--workers=1','--reporter=json',...args);
  const list = run('--list');
  assert.equal(list.code,0);
  assert.equal(p.read('chosen/old.txt'),'stale');
  const result = run();
  assert.deepEqual(result.results.map(r=>r.status),['passed']);
  assert.equal(result.code,0);
  assert.equal(existsSync(resolve(p.cwd,'chosen/old.txt')),false);
  assert.equal(JSON.parse(p.read('chosen/.last-run.json')).status,'passed');
  assert.equal(p.read('similar/old.txt'),'similar');
  assert.equal(p.read('other/old.txt'),'other');
});

test('an output directory cannot clear the test source tree', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {testDir:'specs',outputDir:'specs'};`,
    'specs/a.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code,1);
  assert.match(result.errors[0].message,/output.*test directory/i);
  assert.match(p.read('specs/a.spec.ts'),/test\('a'/);
});

test('a package manifest written as a test artifact does not prevent subsequent runs', t => {
  const p = project(t, {
    'a.spec.ts':`import {test} from '@playwright/test';
      import {writeFileSync} from 'node:fs';
      test('manifest',({},info)=>writeFileSync(info.outputPath('package.json'),'{}'));`,
  });
  for (let i=0; i<2; i++) {
    const r = p.run('--reporter=json');
    assert.equal(r.code,0,JSON.stringify(r.errors));
  }
});

test('generated source artifacts are cleared when their owning test runs again', t => {
  const p = project(t, {
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {existsSync,writeFileSync} from 'node:fs';
      test('export',({},info)=>{
        const file=info.outputPath('bundle.js');
        expect(existsSync(file)).toBe(false);
        writeFileSync(file,'export default 42');
      });`,
  });
  for(let i=0;i<2;i++){
    const r = p.run('--reporter=json');
    assert.equal(r.code,0,JSON.stringify(r.errors));
  }
});

test('sibling and secondary project output roots start clean on a subsequent run', t => {
  const p = project(t, {
    'work/package.json':'{}',
    'work/playwright.config.ts':`export default {projects:[
      {name:'one',outputDir:'../out'},{name:'two',outputDir:'other'}
    ]};`,
    'work/case.spec.ts':`import {test,expect} from '@playwright/test';
      import {existsSync,writeFileSync} from 'node:fs';
      test('export',({},info)=>{
        const file=info.outputPath(info.project.name==='one'?'data.txt':'bundle.js');
        expect(existsSync(file)).toBe(false);
        writeFileSync(file,'export default 42');
      });`,
  });
  for(let i=0;i<2;i++){
    const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=json','--workers=1'],{
      cwd: resolve(p.cwd,'work'),encoding:'utf8',timeout:20000,
    });
    assert.equal(r.status,0,r.stderr+r.stdout.slice(-650));
  }
});

test('a filtered dependency can refresh an artifact it generated on the prior run', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'main',dependencies:['setup'],outputDir:'main-out'}, {name:'setup',outputDir:'setup-out'}
    ]};`,
    'case.spec.ts':`import {test} from '@playwright/test';import {writeFileSync} from 'node:fs';
      test('x',({},info)=>{if(info.project.name==='setup')writeFileSync(info.outputPath('bundle.js'),'42')});`,
  });
  for(const name of ['main','main','setup']) {
    const r = p.run('--reporter=json','--project='+name);
    assert.equal(r.code,0,JSON.stringify(r.errors));
  }
});

test('a dependency can generate source artifacts on a later run after writing only data', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'main',dependencies:['setup'],outputDir:'main-out'}, {name:'setup',outputDir:'setup-out'}
    ]};`,
    'case.spec.ts':`import {test} from '@playwright/test';import {existsSync,writeFileSync} from 'node:fs';
      test('x',({},info)=>{
        if(info.project.name!=='setup')return;
        const state=info.outputPath('state.json');
        writeFileSync(existsSync(state)?info.outputPath('bundle.js'):state,'42');
      });`,
  });
  for(const name of ['main','main','setup']) {
    const r = p.run('--reporter=json','--project='+name);
    assert.equal(r.code,0,JSON.stringify(r.errors));
  }
});

test('a dependency cannot claim ownership of a preexisting attempt directory', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'main',dependencies:['setup'],outputDir:'other'}, {name:'setup',outputDir:'setup-out'}
    ]};`,
    'case.spec.ts':`import {test} from '@playwright/test';test('x',()=>{});`,
    'setup-out/case-x-setup/important.ts':'keep',
  });
  assert.equal(p.run('--reporter=json','--project=main').code,0);
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/output.*source/i);
  assert.equal(p.read('setup-out/case-x-setup/important.ts'),'keep');
});

test('filtering projects preserves artifact ownership independently of last-run history', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'one',outputDir:'first'},{name:'two',outputDir:'second'}
    ]};`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {existsSync,writeFileSync} from 'node:fs';
      test('x',({},info)=>{
        const path = info.outputPath('package.json');
        expect(existsSync(path)).toBe(false);
        writeFileSync(path,'{}');
      });`,
  });
  for(const args of [[],['--project=one'],['--project=two'],[]]) {
    const r = p.run('--reporter=json',...args);
    assert.equal(r.code,0,JSON.stringify(r.errors));
  }
});

test('unselected project roots do not restrict explicitly linked history paths', t => {
  const p = project(t, {
    'playwright.config.js':`export default {projects:[{name:'main'},{name:'other',outputDir:'cache'}]};`,
    'case.spec.ts':`import {test} from '@playwright/test';test('case',()=>{});`,
    'real/keep':'untouched',
  });
  symlinkSync('real',resolve(p.cwd,'cache'),'dir');
  const r = p.run('--reporter=json','--project=main','--last-failed-file=cache/history.json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(JSON.parse(p.read('real/history.json')),{status:'passed',failedTests:[]});
  assert.equal(p.read('real/keep'),'untouched');
});

for (const dependencies of [[],['setup']]) {
test(`custom history remains owned when switching projects with ${dependencies.length} dependencies`, t => {
  const p = project(t, {
    'work/package.json':'{}',
    'work/playwright.config.cjs':`module.exports={projects:[
      {name:'setup',outputDir:'../out'}, {name:'main',dependencies:${JSON.stringify(dependencies)}}
    ]};`,
    'work/case.spec.ts':`import {test} from '@playwright/test';test('case',()=>{});`,
  });
  const run = (...args)=>spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=json','--workers=1',...args],{
    cwd:resolve(p.cwd,'work'),encoding:'utf8',timeout:20000,
  });
  const first = run('--project=main','--last-failed-file=../out/history.json');
  assert.equal(first.status,0,first.stdout+first.stderr);
  assert.deepEqual(JSON.parse(p.read('out/history.json')),{status:'passed',failedTests:[]});
  const second = run('--project=setup');
  assert.equal(second.status,0,second.stdout+second.stderr);
  assert.equal(read(second.stdout).results.length,1);
});
}

test('history from a setup timeout remains owned in an external output directory', t => {
  const p = project(t, {
    'work/package.json':'{}',
    'work/playwright.config.cjs':`module.exports={outputDir:'../out',globalSetup:'./setup.cjs'};`,
    'work/setup.cjs':`module.exports=()=>new Promise(()=>{});`,
    'work/case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  const run = (...args)=>spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=json',...args],{
    cwd:resolve(p.cwd,'work'),encoding:'utf8',timeout:20000,
  });
  assert.equal(run('--global-timeout=500').status,1);
  assert.deepEqual(JSON.parse(p.read('out/.last-run.json')),{status:'timedout',failedTests:[]});
  writeFileSync(resolve(p.cwd,'work/setup.cjs'),`module.exports=()=>{};`);
  const next = run();
  assert.equal(next.status,0,next.stdout+next.stderr);
  assert.equal(read(next.stdout).results.length,1);
});

test('a file named .last-run.json cannot authorize deleting an external directory', t => {
  const p = project(t, {
    'work/package.json':'{}',
    'work/case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
    'out/.last-run.json':'not a run',
    'out/data.txt':'keep',
  });
  const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--output=../out','--workers=1'],{
    cwd:resolve(p.cwd,'work'),encoding:'utf8',timeout:20000,
  });
  assert.equal(p.read('out/data.txt'),'keep');
  assert.equal(p.read('out/.last-run.json'),'not a run');
  assert.equal(r.status,1);
  assert.match(r.stderr,/unrecognized files/);
});

test('a prior run cannot authorize removing new source files in any project root', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'one',outputDir:'first'},{name:'two',outputDir:'second'}
    ]};`,
    'case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  assert.equal(p.run('--reporter=json').code,0);
  for (const root of ['second','first']) {
    mkdirSync(resolve(p.cwd,root,'lib'),{recursive:true});
    const file = resolve(p.cwd,root,'lib/index.ts');
    writeFileSync(file,'export const important = true');
    const run = p.run('--reporter=json');
    assert.equal(run.code,1);
    assert.match(run.errors[0].message,/output.*source/i);
    assert.match(p.read(file),/important/);
    rmSync(file);
  }
});

test('an output override can run when the unselected nested root does not exist', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[{name:'one'},{name:'two',outputDir:'out/two'}]};`,
    'case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  for (let i = 0; i < 2; ++i) {
    const r = p.run('--reporter=json','--project=one','--output=out');
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.equal(r.results.length,1);
  }
});

test('a selected parent output directory cannot erase an unselected child', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[
      {name:'one',outputDir:'out'},{name:'two',outputDir:'out/second'}
    ]};`,
    'out/second/data.txt':'other',
    'case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  const r = p.run('--reporter=json','--project=one');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/output.*project/i);
  assert.equal(p.read('out/second/data.txt'),'other');
  const override = p.run('--reporter=json','--project=one','--output=out');
  assert.equal(override.code,1);
  assert.equal(p.read('out/second/data.txt'),'other');
});

test('collection locates a JavaScript parse failure without rewriting user syntax errors', t => {
  const p = project(t, {
    'package.json':'{}',
    'error.spec.js':`\nconst x = {\n        foo: 'bar';\n};`,
    'throw.spec.js':`throw new SyntaxError('user exception');`,
  });
  const parse=p.run('--reporter=json','error.spec.js');
  assert.equal(parse.code,1);
  assert.match(parse.errors[0].message,/error\.spec\.js:.*\(3:18\)/);
  assert.deepEqual(parse.errors[0].location,{file:resolve(p.cwd,'error.spec.js'),line:3,column:18});
  const thrown=p.run('--reporter=json','throw.spec.js');
  assert.equal(thrown.errors[0].message,'SyntaxError: user exception');
});

test('a failed TypeScript transform retains the actual static import sites in order', t => {
  const p = project(t, {
    'package.json':'{}',
    'case.spec.ts':`\n  import {go} from './helper';go()`,
    'helper.ts':`import type {Other} from './broken';\n    import {x} from './broken';\nexport function go(){return x}`,
    'broken.ts':`\nconst x = {\n        foo: 'bar';\n};`,
  });
  const r=p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].stack,/broken\.ts:.*\(3:18\)[\s\S]*helper\.ts:2:5[\s\S]*case\.spec\.ts:2:3/);
  assert.doesNotMatch(r.errors[0].stack,/helper\.ts:1:/);
});

test('inline type-only imports are not reported as runtime dependency sites', t => {
  const p=project(t,{
    'package.json':'{}',
    'case.spec.ts':`import {type A} from './broken';\nimport {x} from './broken';console.log(x);`,
    'broken.ts':`export const x={foo:'bar';};`,
  });
  const r=p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].stack,/case\.spec\.ts:2:1/);
});

test('missing static CommonJS specifiers retain spelling while dynamic and ESM failures use resolved paths', t => {
  const p=project(t,{
    'package.json':'{}',
    'absent.ts':'export const x=1;',
    'case.spec.ts':`import {x} from './absent.mjs';console.log(x);`,
    'module.spec.mts':`import {x} from './absent.mjs';console.log(x);`,
    'dynamic.spec.ts':`import {test} from '@playwright/test';test('d',async()=>{await import('./absent.mjs')});`,
  });
  const run=file=>p.run('--reporter=json',file);
  const missing=run('case.spec.ts');
  assert.equal(missing.code,1);
  assert.match(missing.errors[0].message,/Cannot find module '\.\/absent\.mjs'/);
  const absolute=`Cannot find module '${resolve(p.cwd,'absent.mjs')}'`;
  assert.ok(run('module.spec.mts').errors[0].message.includes(absolute));
  assert.ok(run('dynamic.spec.ts').results[0].errors[0].message.includes(absolute));
});

test('collection rejects imports between selected test files, including through helpers', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {testDir:'specs'};`,
    'specs/a.test.ts':`import {test} from '@playwright/test';
      import {x} from './bridge';test('first',()=>{if(x!==42)throw Error('wrong')});`,
    'specs/bridge.ts':`export {x} from './b.test';`,
    'specs/b.test.ts':`import {test} from '@playwright/test';export const x=42;test('second',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.results.length,0);
  assert.equal(r.errors[0].message,'Error: test file "a.test.ts" should not import test file "b.test.ts"');
  assert.deepEqual(r.errors[0].location,{file:resolve(p.cwd,'specs/a.test.ts'),line:1,column:1});
  const filtered = p.run('--reporter=json','a.test.ts');
  assert.equal(filtered.code,0,JSON.stringify(filtered.errors));
  assert.equal(filtered.results.length,2);
});

test('CommonJS entry imports are checked after file selection and before grep', t => {
  const p = project(t, {
    'a.spec.cjs':`const {test}=require('@playwright/test');require('./b.spec.cjs');test('first',()=>{});`,
    'b.spec.cjs':`const {test}=require('@playwright/test');test('second',()=>{});`,
  });
  const r = p.run('--reporter=json','--grep=first','--list');
  assert.equal(r.code,1);
  assert.equal(r.errors[0].message,'Error: test file "a.spec.cjs" should not import test file "b.spec.cjs"');
});

test('relative CommonJS package mains support named JSON imports', t => {
  const p = project(t, {
    'package.json':'{}',
    'lib/package.json':'{"main":"data.json"}',
    'lib/data.json':'{"answer":42}',
    'lib/index.ts':'export const answer=0;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from './lib';test('main',()=>expect(answer).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('relative directory packages use Node main resolution only for static CommonJS imports', t => {
  const p = project(t, {
    'package.json':'{}',
    'lib/package.json':'{"main":"index.jsx"}',
    'lib/index.jsx':'export const answer=0;',
    'lib/index.ts':'export const answer=42;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from './lib';
      test('main',()=>expect(answer).toBe(42));`,
    'case.spec.mts':`import {answer} from './lib';console.log(answer);`,
  });
  const cjs = p.run('--reporter=json','case.spec.ts');
  assert.equal(cjs.code,1);
  assert.match(cjs.results[0].errors[0].message,/Received:.*0/);
  const esm = p.run('--reporter=json','case.spec.mts');
  assert.equal(esm.code,1);
  assert.match(esm.errors[0].message,/Directory import/);
});

test('CommonJS configuration can resolve a typed setup hook without executing it', t => {
  const p = project(t, {
    'package.json':'{}',
    'playwright.config.ts':`export default {globalSetup:require.resolve('./auth')};`,
    'auth.ts':`if(process.env.PLAYWRIGHT_TEST!=='1')throw Error('executed during configuration');
      export default ()=>{process.env.AUTH='ok'};`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      test('auth',()=>expect(process.env.AUTH).toBe('ok'));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('terminal collection errors identify the failing source relative to the test root', t => {
  const p = project(t, {
    'playwright.config.js':`export default {testDir:'spec'};`,
    'spec/case.spec.ts':`import './helpers/value';`,
    'spec/helpers/value.ts':`\nexport const a=1;\n\nthrow Error('failed import');\n`,
  });
  const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=list'],{cwd:p.cwd,encoding:'utf8'});
  assert.equal(r.status,1);
  assert.ok(r.stderr.includes(`Error: failed import

   at helpers/value.ts:4

  2 | export const a=1;
  3 |
> 4 | throw Error('failed import');
    |       ^`),r.stderr);
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('terminal test failures indent the source frame without a collection heading', t => {
  const p = project(t, {
    'case.spec.ts':`import {test} from '@playwright/test';
test('body',()=>{
  throw Error('boom');
});`,
  });
  const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--reporter=list'],{cwd:p.cwd,encoding:'utf8'});
  assert.equal(r.status,1);
  assert.ok(r.stdout.includes(`    > 3 |   throw Error('boom');\n        |         ^`),r.stdout);
  assert.doesNotMatch(r.stdout,/at case\.spec\.ts:/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('native ESM reports an unbound require in the original nested source', t => {
  const p = project(t, {
    'case.spec.ts':`import {test} from '@playwright/test';
      import {value} from './entry';test('nested',()=>value);`,
    'entry.ts':`export {value} from './nested';`,
    'nested.ts':`\n      type Value = string;
      const fs = require('fs');
      export const value: Value = typeof fs;`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.match(r.errors[0].message,/require is not defined in ES module scope/);
  assert.deepEqual(r.errors[0].location,{file:resolve(p.cwd,'nested.ts'),line:3,column:18});
});

test('a shebang in a native mts helper does not introduce a CommonJS require', t => {
  const p = project(t, {
    'page.mts':`#!/usr/bin/env node
import {Page} from '@playwright/test';
export const label = (p?: Page) => require('node:path').basename('/case');`,
    'case.spec.ts':`import {test} from '@playwright/test';import {label} from './page.mts';
      test(label(),()=>{});`,
  });
  const r = p.run('--reporter=json','--list');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/require is not defined in ES module scope/);
  assert.equal(r.errors[0].location.line,3);
});

test('a CommonJS entry supplies require to static typed helpers but not native dynamic imports', t => {
  const p = project(t, {
    'package.json':'{}',
    'static.mts':`export const label=()=>require('node:path').basename('/case');`,
    'dynamic.mts':`export const label=()=>require('node:path').basename('/other');`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {label} from './static.mts';
      test(label(),async()=>{
        const other=await import('./dynamic.mts');
        expect(()=>other.label()).toThrow(/require is not defined/);
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results[0].title,'case');
});

test('static CommonJS imports initialize before use in source order', t => {
  const p = project(t, {
    'package.json':'{}',
    'before.ts':`globalThis.events=['before'];`,
    'helper.mts':`globalThis.events.push('helper');
      export const label=()=>require('node:path').basename('/case');`,
    'after.ts':`globalThis.events.push('after');export const value=1;`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
import './before';
test(label(),()=>expect(globalThis.events).toEqual(['before','helper','after','body']));
import {
  label
} from './helper.mts'
globalThis.events.push('body');
export {value} from './after';`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results[0].title,'case');
  assert.equal(r.suites[0].specs[0].line,3);
});

test('moving a late static import preserves apostrophes in its path', t => {
  const p = project(t, {
    'package.json':'{}',
    "it's.json":'{}',
    'case.spec.ts':`import {test} from '@playwright/test';
      test('ok',()=>{});
      import './it\\'s.json';`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('a local export shadows a late star re-export without delaying its side effects', t => {
  const p = project(t, {
    'package.json':'{}',
    'base.mts':`globalThis.ready=true;
      export const a=0;export const label=()=>require('node:path').basename('/case');`,
    'helper.ts':`export const a=globalThis.ready ? 42 : -1;export * from './base.mts';`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {a,label} from './helper';
      test(label(),()=>expect(a).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('a late star re-export accepts a quoted dependency with an apostrophe', t => {
  const p = project(t, {
    'package.json':'{}',
    "it's.json":'{}',
    'case.spec.ts':`import {test} from '@playwright/test';
      test('ok',()=>{});
      export * from "./it's.json";`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('star exports keep working when a local binding has a prototype name', t => {
  const p = project(t, {
    'package.json':'{}',
    'base.mts':`export const label=()=>require('node:path').basename('/case');`,
    'helper.ts':`export * from './base.mts';export const hasOwnProperty=42;`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {hasOwnProperty,label} from './helper';
      test(label(),()=>expect(hasOwnProperty).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('explicit namespace re-exports take precedence over star exports', t => {
  const p = project(t, {
    'package.json':'{}',
    'base.json':'{"ns":0}',
    'other.json':'{"value":42}',
    'helper.ts':`export const marker=1;
      export * from './base.json';
      export * as ns from './other.json';`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {ns} from './helper';
      test('namespace',()=>expect(ns.value).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('named re-exports do not assign through inherited read-only properties', t => {
  const p = project(t, {
    'package.json':'{}',
    'data.json':'{"value":42}',
    'empty.json':'{}',
    'helper.ts':`export {value as lockedKey} from './data.json';export * from './empty.json';`,
    'case.spec.cjs':`const {test,expect}=require('@playwright/test');
      Object.defineProperty(Object.prototype,'lockedKey',{value:0});
      const helper=require('./helper.ts');
      test('ok',()=>expect(helper.lockedKey).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('an imported Object does not replace the intrinsic used to define exports', t => {
  const p = project(t, {
    'package.json':'{}',
    'data.json':'{"value":42}',
    'empty.json':'{}',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {value as Object} from './data.json';
      export const answer=Object;
      export * from './empty.json';
      test('ok',()=>expect(answer).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('compiled CommonJS entries and static helpers resolve typed paths without loading them', t => {
  const p = project(t, {
    'package.json':'{}',
    'auth.ts':`throw Error('resolve executed the module');`,
    'static.mts':`export const label=()=>require('node:path').basename('/case');
      export const auth=()=>require.resolve('./auth');`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {label,auth} from './static.mts';
      test(label(),()=>expect(require.resolve('./auth')).toMatch(/auth\\.ts$/));
      test('helper',()=>expect(auth()).toMatch(/auth\\.ts$/));`,
  });
  const r = p.run('--reporter=json','--workers=1');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,2);
});

test('CommonJS configuration does not inject require into an ESM spec', t => {
  const p = project(t, {
    'playwright.config.cjs':`module.exports={};`,
    'cells.json':'[]',
    'case.spec.ts':`import {test,Page,Locator} from '@playwright/test';
      const cells: (Page | Locator)[] = require('./cells.json');
      test('cells',()=>test.expect(cells).toHaveLength(0));`,
  });
  const r = p.run('--reporter=json','--list');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/require is not defined in ES module scope/);
});

test('a destructured require binding owns resolve calls', t => {
  const p = project(t, {
    'package.json':'{}',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      const {require}={require:{resolve:()=>42}};
      test('local',()=>expect(require.resolve()).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

function compareResolvedEntry(p) {
  const args = ['--reporter=json','--workers=1'];
  const stock = spawnSync(process.execPath,[fileURLToPath(import.meta.resolve('@playwright/test/cli')),'test',...args],
    {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.ifError(stock.error);
  assert.ok(stock.stdout,stock.stderr);
  const expected = read(stock.stdout);
  const actual = p.run(...args);
  assert.equal(actual.code,stock.status,JSON.stringify(actual.errors));
  const diagnostics = report=>report.errors.map(({message,location})=>({message,location}));
  assert.deepEqual(diagnostics(actual),diagnostics(expected));
  if (stock.status === 0) {
    assert.deepEqual(actual.results.map(r=>[r.title,r.status]),[['case','passed'],['other','passed']]);
  } else {
    assert.match(expected.errors[0].message,/should not import test file/);
    assert.deepEqual(actual.results,[]);
  }
}

test('resolving a test file follows stock collection on the current Node version', t => {
  const p = project(t, {
    'package.json':'{}',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      global.resolving=true;
      expect(require.resolve('./other.spec')).toBe(require('node:path').join(__dirname,'other.spec.ts'));
      global.resolving=false;
      test('case',()=>{});`,
    'other.spec.ts':`import {test} from '@playwright/test';
      if(global.resolving)throw Error('executed during resolution');test('other',()=>{});`,
  });
  compareResolvedEntry(p);
});

test('CommonJS resolution through a helper follows stock collection', t => {
  const p = project(t, {
    'case.spec.cjs':`const {test,expect}=require('@playwright/test');
      global.resolving=true;
      expect(require('./helper.cjs')).toBe(require('node:path').join(__dirname,'other.spec.cjs'));
      global.resolving=false;
      test('case',()=>{});`,
    'helper.cjs':`module.exports=require.resolve('./other.spec.cjs');`,
    'other.spec.cjs':`if(global.resolving)throw Error('executed during resolution');
      require('@playwright/test').test('other',()=>{});`,
  });
  compareResolvedEntry(p);
});

test('a JavaScript entry in a module package cannot use implicit require', t => {
  const p = project(t, {
    'case.spec.js':`const {test}=require('@playwright/test');test('case',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/require is not defined in ES module scope/);
  assert.deepEqual(r.results,[]);
});

test('a required JavaScript helper in a module package has worker-local CommonJS state', t => {
  const p = project(t, {
    'helper.js':`const path=require('node:path');let n=0;
      module.exports=()=>[path.basename(__filename),++n];`,
    'case.spec.cjs':`const {test,expect}=require('@playwright/test');
      const next=require('./helper');
      for(const title of ['a','b'])test(title,()=>expect(next()).toEqual(['helper.js',1]));`,
  });
  const r = p.run('--reporter=json','--fully-parallel','--workers=2');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(new Set(r.results.map(x=>x.workerIndex)).size,2);
});

test('a configuration can check merged projects without exporting a default', t => {
  const p = project(t, {
    'package.json':'{}',
    'playwright.config.ts':`import {defineConfig,expect} from '@playwright/test';
      const merged=defineConfig({projects:[{name:'web',timeout:1000}]},{projects:[{name:'web',timeout:2000}]});
      expect(merged.projects[0].timeout).toBe(2000);`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      test('default',({},info)=>expect(info.project.timeout).toBe(30000));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

for (const [ext,source,timeout] of [
  ['ts','export const timeout=1234;',1234],
  ['ts','export default {timeout:3456,default:{timeout:1111}};',3456],
  ['cjs','module.exports={timeout:1111,default:{timeout:4567}};',4567],
  ['ts','export default undefined;',undefined],
  ['cjs','module.exports=null;',undefined],
]) {
  test(`stock config selection: ${source}`, t => {
    const p = project(t, {
      'package.json':'{}',
      [`playwright.config.${ext}`]:source,
      'case.spec.ts':`import {test} from '@playwright/test';test('case',()=>{});`,
    });
    const run = (...args)=>spawnSync(process.execPath,[...args,'--list','--reporter=json'],
      {cwd:p.cwd,encoding:'utf8',timeout:20000});
    const stock = run(fileURLToPath(import.meta.resolve('@playwright/test/cli')),'test');
    const actual = run(resolve('src/runner.ts'));
    for(const result of [stock,actual]) {
      assert.ifError(result.error);
      assert.equal(result.status,timeout === undefined ? 1 : 0,result.stderr);
      if (timeout === undefined) {
        assert.equal(result.stdout,'');
        assert.match(result.stderr,/Configuration file must export a single object/);
      } else {
        assert.equal(read(result.stdout).config.projects[0].timeout,timeout);
      }
    }
  });
}

test('native ESM configuration has no implicit require.resolve', t => {
  const p = project(t, {
    'playwright.config.mjs':`export default {globalSetup:require.resolve('./auth.js')};`,
    'auth.js':`export default ()=>{};`,
    'case.spec.js':`import {test} from '@playwright/test';test('ok',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/require is not defined/);
});

test('a config directory resolves setup packages from its own dependency tree', t => {
  const p = project(t, {
    'nested/playwright.config.cts':`module.exports={globalSetup:'my-setup'};`,
    'nested/node_modules/my-setup/index.js':`module.exports=()=>{process.env.SETUP_SOURCE='nested'};`,
    'nested/case.spec.ts':`import {test,expect} from '@playwright/test';
      test('scope',()=>expect(process.env.SETUP_SOURCE).toBe('nested'));`,
    'outside.spec.ts':`throw Error('wrong root');`,
  });
  const r = p.run('--config=nested','--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('a directory without a config is the root for test discovery', t => {
  const p = project(t, {
    'nested/case.spec.js':`import {test} from '@playwright/test';test('nested',()=>{});`,
    'outside.spec.ts':`throw Error('wrong root');`,
  });
  const r = p.run('--config=nested','--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('a non-function global hook reports its path and prevents collection', t => {
  const p = project(t, {
    'playwright.config.js':`export default {globalSetup:'./hooks/setup.ts'};`,
    'hooks/setup.ts':'export default 42;',
    'case.spec.ts':`throw Error('unexpected collection');`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.errors.length,1);
  assert.match(r.errors[0].message,/hooks[/\\]setup\.ts: file must export a single function\./);
});

test('the Playwright test environment spans global setup, collection and teardown', t => {
  const p = project(t, {
    'playwright.config.js':`if(!process.env.TEST_WORKER_INDEX)delete process.env.PLAYWRIGHT_TEST;
      export default {globalSetup:'./setup.js',globalTeardown:'./teardown.js'};`,
    'setup.js':`import {appendFileSync} from 'node:fs';
      export default ()=>{appendFileSync('seen','setup:'+process.env.PLAYWRIGHT_TEST+';')};`,
    'teardown.js':`import {appendFileSync} from 'node:fs';
      export default ()=>{appendFileSync('seen','cleanup:'+process.env.PLAYWRIGHT_TEST+';')};`,
    'case.spec.js':`import {test,expect} from '@playwright/test';import {appendFileSync} from 'node:fs';
      if(!process.env.TEST_WORKER_INDEX)appendFileSync('seen','collect:'+process.env.PLAYWRIGHT_TEST+';');
      test('ok',()=>expect(process.env.PLAYWRIGHT_TEST).toBe('1'));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(p.read('seen'),'setup:1;collect:1;cleanup:1;');
  assert.equal(r.code,0,JSON.stringify(r.errors));
});

test('global setup runs before collection even for modules imported by config', t => {
  const p = project(t, {
    'playwright.config.js':`import './shared.js';export default {globalSetup:'./setup.js'};`,
    'setup.js':`import {state} from './shared.js';
      export default ()=>{if(state.loaded) throw Error('already loaded');};`,
    'shared.js':'export const state={loaded:false};',
    'case.spec.js':`import {test} from '@playwright/test';import {state} from './shared.js';
      state.loaded=true;test('scope',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('global teardown sees discovery state and reports failure after a passing test', t => {
  const p = project(t, {
    'playwright.config.js':`export default {globalSetup:'./setup.js',globalTeardown:'./teardown.js'};`,
    'shared.js':'export const state={loaded:false};',
    'setup.js':`import {state} from './shared.js';
      export default ()=>{if(state.loaded) throw Error('setup came too late');};`,
    'teardown.js':`import {state} from './shared.js';
      export default ()=>{if(state.loaded) throw Error('cleanup failed');};`,
    'case.spec.js':`import {test} from '@playwright/test';import {state} from './shared.js';
      state.loaded=true;test('scope',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(result=>result.status),['passed']);
  assert.equal(r.errors.length,1);
  assert.match(r.errors[0].message,/cleanup failed/);
});

test('all global cleanup errors reach reporters in teardown order', t => {
  const p = project(t, {
    'playwright.config.js':`export default {globalSetup:['./a.js','./b.js'],globalTeardown:['./c.js','./d.js']};`,
    'case.spec.js':`import {test} from '@playwright/test';test('x',()=>{});`,
    'a.js':`export default ()=>()=>{throw Error('failure-a')};`,
    'b.js':`export default ()=>()=>{throw Error('failure-b')};`,
    'c.js':`export default ()=>{throw Error('failure-c')};`,
    'd.js':`export default ()=>{throw Error('failure-d')};`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.errors.map(e=>e.message.match(/failure-(\w)/)?.[1]),['b','a','c','d']);
});

test('setup can generate tests and cleanup runs after collection errors', t => {
  const p = project(t, {
    'playwright.config.js':`export default {globalSetup:'./setup.js'};`,
    'setup.js':`import {writeFileSync} from 'node:fs';export default ()=>{
      writeFileSync('generated.spec.js',"throw Error('collection failed')");
      return ()=>writeFileSync('cleanup','done');
    };`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/collection failed/);
  assert.equal(p.read('cleanup'),'done');
});

test('relative packages try typed mains before native index and preserve sibling defaults', t => {
  const p = project(t, {
    'package.json':'{}',
    'a/package.json':'{"main":"src"}',
    'a/src.ts':'export default 17;',
    'a/index.js':'module.exports=0;',
    'b/package.json':'{}',
    'b/index.tsx':'export default 42;',
    'b/index.jsx':'export default 0;',
    'c/package.json':'{}',
    'c/index.jsx':'export default 11;',
    'page.ts':'export default 23;',
    'data.json':'{"ok":true}',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import a from './a';import b from './b';import c from './c';
      import v from './page';import d from './data.json';
      test('packages',()=>expect([a,b,c,v,d.ok]).toEqual([17,42,11,23,true]));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('relative package directories support typed mains and typed index fallbacks', t => {
  const p = project(t, {
    'package.json':'{}',
    'lib/package.json':'{"name":"lib"}',
    'lib/index.ts':'export const a=17;',
    'other/package.json':'{"main":"./src"}',
    'other/src.ts':'export const b=42;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {a} from './lib';import {b} from './other';
      test('packages',()=>expect([a,b]).toEqual([17,42]));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('workspace re-exports preserve named and default imports through local helpers', t => {
  const p = project(t, {
    'package.json':'{}',
    'node_modules/.keep':'',
    'library/package.json':'{"name":"library"}',
    'library/value.ts':'export default 17;export const answer=42;',
    'helper.ts':`export {default,answer} from 'library/value';`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import item,{answer} from './helper';
      test('re-export',()=>expect([item,answer]).toEqual([17,42]));`,
  });
  symlinkSync(resolve(p.cwd,'library'),resolve(p.cwd,'node_modules/library'),'dir');
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('a malformed tsconfig fails before a spec can execute', t => {
  const p = project(t, {
    'tsconfig.json':`\n      "foo": "bar"\n`,
    'case.spec.ts':`import {test} from '@playwright/test';test('never',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/Failed to load tsconfig file at .*tsconfig\.json:\nJSON5: invalid character ':' at 2:12/);
  assert.equal(r.results.length,0);
});

test('jsconfig cannot replace Node builtins with project files', t => {
  const p = project(t, {
    'jsconfig.json':'{"compilerOptions":{"paths":{"path":["./fake.js"]}}}',
    'fake.js':`export const basename=()=>'wrong';`,
    'case.spec.js':`import {test,expect} from '@playwright/test';import {basename} from 'path';
      test('builtin',()=>expect(basename('a/b')).toBe('wrong'));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'failed');
  assert.match(r.results[0].errors[0].message,/Received:.*"b"/);
});

test('direct imports and configuration re-exports share one module instance', t => {
  const p = project(t, {
    'shared.js':'export const state={count:0};',
    'playwright.config.js':`export {state} from './shared.js';export default {};`,
    'case.spec.js':`import {test,expect} from '@playwright/test';
      import {state} from './shared.js';
      import {state as configured} from './playwright.config.js';
      if (state!==configured) throw Error('duplicate singleton');
      const count=++state.count;
      test('identity',()=>expect(count).toBe(1));`,
  });
  const r = p.run('--reporter=json','--repeat-each=2','--workers=1');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,2);
});

test('importing the config reuses its original aliases within each worker', t => {
  const p = project(t, {
    'package.json':'{}',
    'tsconfig.json':'{"compilerOptions":{"paths":{"alias":["./config-values"]}}}',
    'tests.json':'{"compilerOptions":{"paths":{"alias":["./test-values"]}}}',
    'config-values.ts':'export const configValue=17;',
    'test-values.ts':'export const testValue=42;',
    'playwright.config.ts':`export {configValue} from 'alias';
      export const state={count:0};
      export default {testDir:'./tests',tsconfig:'./tests.json'};`,
    'tests/case.spec.ts':`import {test,expect} from '@playwright/test';
      import {configValue,state} from '../playwright.config';
      import {testValue} from 'alias';
      const count=++state.count;
      test('scope',()=>expect([configValue,testValue,count]).toEqual([17,42,1]));`,
  });
  const r = p.run('--reporter=json','--repeat-each=2','--workers=1');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,2);
});

test('TypeScript paths do not redirect JavaScript without allowJs', t => {
  const p = project(t, {
    'package.json':'{}',
    'tsconfig.json':'{"compilerOptions":{"paths":{"alias/*":["./shared/*"]}}}',
    'shared/item.ts':'module.exports={answer:42};',
    'case.spec.js':`import {test,expect} from '@playwright/test';
      const {answer}=require('alias/item');test('alias',()=>expect(answer).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.match(r.errors[0].message,/Cannot find module 'alias\/item'/);
});

test('a nearer jsconfig supplies paths for JavaScript and TypeScript', t => {
  const p = project(t, {
    'package.json':'{}',
    'tsconfig.json':'{"compilerOptions":{"allowJs":true,"paths":{"alias/*":["./other/*"]}}}',
    'other/item.ts':'export const answer=0;',
    'app/jsconfig.json':'{"compilerOptions":{"paths":{"alias/*":["./shared/*"]}}}',
    'app/shared/item.ts':'module.exports={answer:42};',
    'app/one.spec.js':`import {test,expect} from '@playwright/test';
      const {answer}=require('alias/item');test('js',()=>expect(answer).toBe(42));`,
    'app/two.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from 'alias/item';test('ts',()=>expect(answer).toBe(42));`,
  });
  const r = p.run('--reporter=json','--workers=1');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,2);
});

test('project references supply fallback paths relative to each referenced file', t => {
  const p = project(t, {
    'tsconfig.json':'{"references":[{"path":"./missing.json"},{"path":"./cfg/tests.json"}]}',
    'cfg/tests.json':'{"references":[{"path":"../tsconfig.json"}],"compilerOptions":{"paths":{"alias/*":["../shared/*"]}}}',
    'shared/item.ts':'export const answer=42;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from 'alias/item';test('ref',()=>expect(answer).toBe(42));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('baseUrl applies to dotted package names but never to relative paths', t => {
  const p = project(t, {
    'tsconfig.json':'{"compilerOptions":{"baseUrl":"src"}}',
    'src/.value.ts':'export const value=42;',
    'src/index.ts':'export const local=0;',
    'tests/index.ts':'export const local=17;',
    'tests/case.spec.ts':`import {test,expect} from '@playwright/test';
      import {value} from '.value';import {local} from '.';
      test('paths',()=>expect([value,local]).toEqual([42,17]));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('extensionless and explicit imports select distinct source files in stock order', t => {
  const p = project(t, {
    'item.jsx':`export const value='jsx';`,
    'item.ts':`export const value='ts';`,
    'item.tsx':`export const value='tsx';`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {value as explicit} from './item.js';
      import {value as bare} from './item';
      test('order',()=>expect([explicit,bare]).toEqual(['jsx','ts']));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('explicit JavaScript extensions substitute the corresponding typed source only', t => {
  const p = project(t, {
    'widget.tsx':`export const value='tsx';`,
    'data.mts':`export const value='mts';`,
    'common.cts':`export const value='cts';`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {value as widget} from './widget.jsx';
      import {value as data} from './data.mjs';
      import {value as common} from './common.cjs';
      test('types',()=>expect([widget,data,common]).toEqual(['tsx','mts','cts']));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

for (const type of ['module','commonjs']) {
  test(`mapped ${type} directories prefer the package main field over index`, t => {
    const p = project(t, {
      'package.json':JSON.stringify({type}),
      'tsconfig.json':'{"compilerOptions":{"paths":{"lib/*":["./modules/*"]}}}',
      'modules/widget/package.json':JSON.stringify({type,main:'entry.js',exports:'./wrong.ts'}),
      'modules/widget/entry.ts':'export const answer=42;',
      'modules/widget/index.ts':'export const answer=0;',
      'modules/widget/wrong.ts':'throw Error("wrong entry");',
      'case.spec.ts':`import {test,expect} from '@playwright/test';
        import {answer} from 'lib/widget';
        test('main',()=>expect(answer).toBe(42));`,
    });
    const r = p.run('--reporter=json');
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.equal(r.results.length,1);
  });
}

test('a dangling workspace link preserves the native missing module error', t => {
  const p = project(t, {
    'package.json':'{}',
    'node_modules/.keep':'',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      test('missing',()=>{
        expect(()=>require('broken/sub')).toThrow(/Cannot find module 'broken\\/sub'/);
      });`,
  });
  symlinkSync(resolve(p.cwd,'gone'),resolve(p.cwd,'node_modules/broken'),'dir');
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('static workspace imports read named JSON properties through CommonJS', t => {
  const p = project(t, {
    'package.json':'{}',
    'node_modules/.keep':'',
    'library/package.json':'{"name":"library"}',
    'library/value.json':'{"answer":42}',
    'library/value.ts':'export const answer=0;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import data,{answer} from 'library/value';
      test('json',async()=>{
        expect(data).toBe(require('library/value'));
        expect(answer).toBe(42);
        await expect(import('library/value')).rejects.toMatchObject({code:'ERR_MODULE_NOT_FOUND'});
      });`,
  });
  symlinkSync(resolve(p.cwd,'library'),resolve(p.cwd,'node_modules/library'),'dir');
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('workspace imports prefer a JavaScript file over a same-name TypeScript file', t => {
  const p = project(t, {
    'package.json':'{}',
    'node_modules/.keep':'',
    'library/package.json':'{"name":"library"}',
    'library/value.js':'exports.answer=0;',
    'library/value.ts':'export const answer=42;',
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from 'library/value';
      test('not the TS implementation',()=>expect(answer).toBe(42));`,
  });
  symlinkSync(resolve(p.cwd,'library'),resolve(p.cwd,'node_modules/library'),'dir');
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'failed');
  assert.match(r.results[0].errors[0].message,/Received:.*0/);
});

test('CommonJS loads chained workspace TypeScript subpaths through real package links', t => {
  const p = project(t, {
    'package.json':'{}',
    'app/node_modules/@local/.keep':'',
    'packages/core/node_modules/@local/.keep':'',
    'packages/core/package.json':'{"name":"@local/core","type":"module"}',
    'packages/core/src/values.ts':`export {answer} from '@local/shared/src/data.utils';`,
    'packages/shared/package.json':'{"name":"@local/shared","type":"module"}',
    'packages/shared/src/data.utils.ts':`export const answer:number=42;`,
    'app/tests/case.spec.ts':`import {test,expect} from '@playwright/test';
      import {answer} from '@local/core/src/values';
      test('linked',()=>expect(answer).toBe(42));`,
    'app/tests/native.spec.cts':`const {test,expect}=require('@playwright/test');
      const {answer}=require('@local/core/src/values');
      test('required',()=>expect(answer).toBe(42));`,
    'app/tests/module.spec.mts':`import {answer} from '@local/core/src/values';console.log(answer);`,
    'app/tests/dynamic.spec.ts':`import {test,expect} from '@playwright/test';
      test('dynamic',async()=>await expect(import('@local/core/src/values')).rejects.toMatchObject({code:'ERR_MODULE_NOT_FOUND'}));`,
  });
  symlinkSync(resolve(p.cwd,'packages/core'),resolve(p.cwd,'app/node_modules/@local/core'),'dir');
  symlinkSync(resolve(p.cwd,'packages/shared'),resolve(p.cwd,'packages/core/node_modules/@local/shared'),'dir');
  const run = file => p.run('--reporter=json','--workers=1',file);
  for (const file of ['case.spec.ts','native.spec.cts','dynamic.spec.ts']) {
    const r = run(file);
    assert.equal(r.code,0,JSON.stringify([file,r.errors,r.results]));
    assert.equal(r.results.length,1);
  }
  const esm = run('module.spec.mts');
  assert.equal(esm.code,1);
  assert.match(esm.errors[0].message,/Cannot find module/);
  writeFileSync(resolve(p.cwd,'packages/core/package.json'),'{"name":"@local/core","type":"module","exports":{".":"./src/values.ts"}}');
  const blocked = run('case.spec.ts');
  assert.equal(blocked.code,1);
  assert.match(blocked.errors[0].message,/not defined by "exports"/);
});

test('CommonJS TSX loads the JSX runtime provided by the installed Playwright version or project', t => {
  const p = project(t, {
    'package.json':'{}',
    'case.spec.tsx':`import {test,expect} from '@playwright/test';
      const view=<span>hi</span>;
      test('view',()=>expect(view.props.children).toBe('hi'));`,
  });
  const stock = spawnSync(process.execPath,[fileURLToPath(import.meta.resolve('@playwright/test/cli')),'test','--workers=1','--reporter=json'],
    {cwd:p.cwd,encoding:'utf8',timeout:20000});
  const oracle = read(stock.stdout);
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,stock.status,JSON.stringify(r.errors));
  if (stock.status === 0) {
    assert.deepEqual(r.results.map(x=>x.title),['view']);
  } else {
    assert.match(oracle.errors[0].message,/Cannot find module 'react\/jsx-runtime'/);
    assert.match(r.errors[0].message,/Cannot find module 'react\/jsx-runtime'/);
  }
});

test('top-level TSX uses Playwright JSX values without a global React binding', t => {
  const p = project(t, {
    'package.json':'{}',
    'tsconfig.json':'{"compilerOptions":{"paths":{"playwright/jsx-runtime":["./shadow.ts"]}}}',
    'shadow.ts':`throw Error('project alias must not replace the generated JSX runtime');`,
    'case.spec.tsx':`import {test,expect} from '@playwright/test';
      const node = <section id="info">Hello <b>world</b></section>;
      test('element',()=>expect(node).toEqual({__pw_type:'jsx',type:'section',props:{
        id:'info',children:['Hello ',{__pw_type:'jsx',type:'b',props:{children:'world'}}]
      }}));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results.length,1);
});

test('required JSX fragments retain CommonJS exports and worker-local state', t => {
  const p = project(t, {
    'package.json':'{}',
    'helper.jsx':`let counter=0;
      module.exports={next:()=>++counter, render:()=> <><span>label</span></>};`,
    'case.spec.js':`const {next,render}=require('./helper');
      import {test,expect} from '@playwright/test';
      const atLoad=next();
      test('fragment',()=>{
        expect(atLoad).toBe(1);
        expect(render()).toEqual({__pw_type:'jsx',type:{__pw_jsx_fragment:true},props:{
          children:{__pw_type:'jsx',type:'span',props:{children:'label'}}
        }});
      });`,
  }, tmpdir());
  const r = p.run('--reporter=json','--workers=1');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results]));
  assert.equal(r.results.length,1);
});

test('stylesheet text in a comment preserves parse diagnostics in user source', t => {
  const p=project(t,{
    'package.json':'{}',
    'a.spec.ts':`import {test} from '@playwright/test';/* .css */ const x=1; const x=2;test('a',()=>{});`,
  });
  const r=p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.errors[0].location,{file:resolve(p.cwd,'a.spec.ts'),line:1,column:66});
});

test('CommonJS static stylesheet imports disappear without intercepting dynamic imports', t => {
  const p = project(t, {
    'package.json':'{}',
    'a.spec.ts':`import {test,expect} from '@playwright/test';
      import './missing.css';
      import theme, {color} from 'package/theme.css';
      test('empty',async()=>{
        expect(typeof theme).toBe('undefined');
        expect(typeof color).toBe('undefined');
        expect("import './missing.css';").toContain('missing.css');
        await expect(import('./missing.css')).rejects.toMatchObject({code:'ERR_MODULE_NOT_FOUND'});
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(r.results[0].status,'passed');
});

test('test imports cannot reconfigure already loaded reporters', t => {
  const p = project(t, {
    'case.spec.ts':`import {test} from '@playwright/test';
      process.env.PW_TEST_REPORTER='./unknown.cjs';
      test('pass',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0);
  assert.equal(r.results[0].status,'passed');
});

test('a crashed worker leaves its generated source artifacts identifiable for a fresh invocation', t => {
  const p = project(t, {
    'case.spec.ts':`import {test} from '@playwright/test';
      import {existsSync,writeFileSync} from 'node:fs';
      import {AsyncResource} from 'node:async_hooks';
      const external=new AsyncResource('external');
      test('restart',({},info)=>{
        if (existsSync('started')) return;
        writeFileSync('started','yes');
        writeFileSync(info.outputPath('bundle.js'),'export default 42');
        external.runInAsyncScope(()=>process.exit(17));
      });`,
  });
  assert.equal(p.run('--reporter=json').code,1);
  assert.equal(p.read('test-results/case-restart/bundle.js'),'export default 42');
  const fresh=p.run('--reporter=json');
  assert.equal(fresh.code,0,JSON.stringify(fresh.errors));
  assert.equal(existsSync(resolve(p.cwd,'test-results/case-restart/bundle.js')),false);
});

test('a resumed host cannot erase evidence from earlier attempts', t => {
  const p = project(t, {
    'case.spec.ts':`import {test} from '@playwright/test';
      import {writeFileSync} from 'node:fs';
      import {AsyncResource} from 'node:async_hooks';
      const external=new AsyncResource('external');
      test('restart',({},info)=>{
        writeFileSync(info.outputPath('evidence.txt'),String(info.retry));
        if(!info.retry)external.runInAsyncScope(()=>process.exit(17));
      });`,
  });
  const r = p.run('--reporter=json','--retries=1');
  assert.deepEqual(r.results.map(x=>x.status),['failed','passed']);
  assert.equal(p.read('test-results/case-restart/evidence.txt'),'0');
  assert.equal(p.read('test-results/case-restart-retry1/evidence.txt'),'1');
});

test('output cleanup protects nested source files when the test root is the project', t => {
  const p = project(t, {
    'specs/inner/a.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  const result = p.run('--reporter=json','--output=specs');
  assert.equal(result.code,1);
  assert.match(p.read('specs/inner/a.spec.ts'),/test\('a'/);
  assert.match(result.errors[0].message,/output.*source/i);
});

test('output cleanup refuses symlink roots before removing any project artifacts', t => {
  const p = project(t, {
    'playwright.config.ts':`export default {projects:[{outputDir:'local'},{outputDir:'link/files'}]};`,
    'local/old.txt':'local',
    'elsewhere/files/old.txt':'untouched',
    'case.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});`,
  });
  symlinkSync(resolve(p.cwd,'elsewhere'),resolve(p.cwd,'link'));
  const result = p.run('--reporter=json','--workers=1');
  assert.equal(result.code,1);
  assert.equal(result.results.length,0);
  assert.match(result.errors[0].message,/Symlink/);
  assert.equal(p.read('elsewhere/files/old.txt'),'untouched');
  assert.equal(p.read('local/old.txt'),'local');
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('stock and Millwright can rerun each other’s failed project repetitions after a declaration moves', t => {
  const source = `import {test} from '@playwright/test';
    test.describe('suite',()=>test('title',({},info)=>{
      if (info.repeatEachIndex===1) throw Error(info.testId);
    }));`;
  const p = project(t, {
    'playwright.config.js':`export default {testDir:'spec',projects:[{name:'web',testDir:'spec/sub'}],repeatEach:2};`,
    'spec/sub/case.spec.ts':source,
  });
  const stock = (...args) => {
    const r = spawnSync(process.execPath,[fileURLToPath(import.meta.resolve('@playwright/test/cli')),'test','--workers=1','--reporter=json',...args],
      {cwd:p.cwd,encoding:'utf8',timeout:20000});
    assert.equal(r.status,1,r.stderr);
    return read(r.stdout);
  };
  const history = () => JSON.parse(p.read('test-results/.last-run.json'));
  assert.equal(stock().results.length,2);
  const original = history();
  assert.equal(original.failedTests.length,1);
  writeFileSync(resolve(p.cwd,'spec/sub/case.spec.ts'),`import {test as extra} from '@playwright/test';
    extra('first',()=>{});\n${source}`);
  const rerun = p.run('--workers=1','--reporter=json','--last-failed');
  assert.equal(rerun.code,1);
  assert.deepEqual(rerun.results.map(r=>r.title),['title']);
  assert.ok(rerun.results[0].error.message.includes(original.failedTests[0]));
  assert.deepEqual(history(),original);
  assert.deepEqual(stock('--last-failed').results.map(r=>r.title),['title']);
});

test('a single CLI browser uses the stock project identity for history and setup', t => {
  const p = project(t, {
    'playwright.config.cjs':`module.exports={name:'default',globalSetup:'./setup.cjs'};`,
    'setup.cjs':`module.exports=({projects})=>require('node:fs').writeFileSync('names',JSON.stringify(projects.map(p=>p.name)));`,
    'case.spec.ts':`import {test} from '@playwright/test';
      test('pass',()=>{});test('fail',({},info)=>{throw Error(info.testId)});`,
  });
  const args = ['--browser=chromium','--workers=1','--reporter=json'];
  const stock = spawnSync(process.execPath,[fileURLToPath(import.meta.resolve('@playwright/test/cli')),'test',...args],
    {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.equal(stock.status,1,stock.stderr);
  const original = JSON.parse(p.read('test-results/.last-run.json'));
  assert.equal(original.failedTests.length,1);
  writeFileSync(resolve(p.cwd,'names'),'');
  const r = p.run(...args,'--last-failed');
  assert.deepEqual(r.results.map(x=>[x.title,x.project.name]),[['fail','chromium']]);
  assert.ok(r.results[0].error.message.includes(original.failedTests[0]));
  assert.deepEqual(JSON.parse(p.read('names')),['chromium']);
  assert.deepEqual(JSON.parse(p.read('test-results/.last-run.json')),original);
});

test('duplicate identities are diagnosed in every entry before focus or location filtering', t => {
  const p = project(t, Object.fromEntries(['a','b'].map(name=>[name+'.spec.ts',`import {test} from '@playwright/test';
test.describe('suite',()=>test('same',()=>{}));
test.describe('suite',()=>test.only('same',()=>{}));`])));
  const r = p.run('--reporter=json','a.spec.ts:2','b.spec.ts:3');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.deepEqual(r.errors.map(e=>e.message),['a','b'].map(name=>
    `Error: duplicate test title "suite › same", first declared in ${name}.spec.ts:2`));
  assert.deepEqual(r.errors.map(e=>e.location.line),[3,3]);
});

test('last-failed filters after sharding and retains dependencies and teardown', t => {
  const p = project(t, {
    'playwright.config.js':`export default {projects:[
      {name:'setup',testMatch:/setup.spec.ts/,teardown:'clean'},
      {name:'main',testMatch:/[ab]\\.spec.ts/,dependencies:['setup']},
      {name:'clean',testMatch:/clean.spec.ts/}
    ]};`,
    'setup.spec.ts':`import {test} from '@playwright/test';test('setup',()=>{});`,
    'clean.spec.ts':`import {test} from '@playwright/test';test('cleanup',()=>{});`,
    'a.spec.ts':`import {test} from '@playwright/test';test('a',()=>{});test('a2',()=>{});`,
    'b.spec.ts':`import {test} from '@playwright/test';test('b',()=>{});test('failed',()=>{throw Error('b')});`,
  });
  const run = (...args) => p.run('--workers=1','--project=main','--shard=2/2','--reporter=json',...args);
  assert.deepEqual(run().results.map(r=>r.title),['setup','b','failed','cleanup']);
  assert.deepEqual(run('--last-failed').results.map(r=>r.title),['setup','failed','cleanup']);
});

test('the first filtered project owns last-run history even with a nested config', t => {
  const p = project(t, {
    'package.json':'{}',
    'test-results/.last-run.json':'other suite',
    'nested/playwright.config.ts':`export default {projects:[
      {name:'other',outputDir:'other'},{name:'first',outputDir:'test-results'},{name:'second',outputDir:'second'}
    ]};`,
    'nested/case.spec.ts':`import {test} from '@playwright/test';test('pass',()=>{});`,
  });
  const r = p.run('--reporter=json','--config=nested/playwright.config.ts','--project=second','--project=first');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.equal(p.read('test-results/.last-run.json'),'other suite');
  assert.equal(JSON.parse(p.read('nested/test-results/.last-run.json')).status,'passed');
});

test('named imports can bind CommonJS path names after other specifiers', t => {
  const p = project(t, {
    'package.json':'{}',
    'helper.ts':`export const x=1;export {x as __dirname,x as __filename};`,
    'case.spec.ts':`import {test,expect} from '@playwright/test';
      import {x,__dirname,__filename} from './helper';
      test('binding',()=>expect([__dirname,__filename]).toEqual([x,x]));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results[0]?.errors]));
});

test('default test artifacts use the nearest package root and explicit output overrides it', t => {
  const p = project(t, {
    'package.json':'{}',
    'nested/playwright.config.ts':'export default {testDir:"specs"};',
    'nested/specs/a.spec.ts':`import {test} from '@playwright/test';
      import {writeFileSync} from 'node:fs';
      test('path',({},info)=>writeFileSync(info.outputPath('file'),'ok'));`,
  });
  const run = (...args) => p.run('--reporter=json','--config=nested/playwright.config.ts',...args);
  assert.equal(run().code,0);
  assert.equal(p.read('test-results/a-path/file'),'ok');
  assert.equal(run('--output=custom').code,0);
  assert.equal(p.read('custom/a-path/file'),'ok');
});

test('import syntax in CommonJS projects retains the entry and helper file globals', t => {
  const p = project(t, {
    'package.json':'{"type":"commonjs"}',
    'dir/helper.js':`export const location = [__filename, __dirname];`,
    'case.spec.js':`import {test,expect} from '@playwright/test';
      import {location} from './dir/helper';
      test('path',()=>{
        expect(__dirname).toBe(process.cwd());
        expect(__filename).toBe(process.cwd()+'/case.spec.js');
        expect(location).toEqual([__dirname+'/dir/helper.js',__dirname+'/dir']);
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify([r.errors,r.results[0]?.errors]));
});

test('unique output folders fit the byte limit even when sanitized names collide', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[{name:'p'.repeat(245)},{name:'界'.repeat(82)}]};`,
    'case.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync,writeFileSync} from 'node:fs';
      for(const title of ['a_b','a-b'])test(title,({},info)=>{
        const file=info.outputPath('owner');
        writeFileSync(file,title);
        appendFileSync('files',file+'\\n');
      });`,
  });
  const r = p.run('--reporter=json','--workers=1');
  assert.equal(r.code,0,JSON.stringify(r.results.map(result=>result.errors)));
  const files = p.read('files').trim().split('\n');
  assert.equal(new Set(files).size,4);
  assert.deepEqual(files.map(p.read),['a_b','a-b','a_b','a-b']);
});

test('output directories retain Unicode and shorten the entry and title before adding worker suffixes', t => {
  const p = project(t, {
    'package.json':'{}',
    'playwright.config.ts':`export default {name:'Web_Kit',repeatEach:2};`,
    'one_2.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      import {basename} from 'node:path';
      for(const title of ['こんにちは世界','Trim '+ 'a'.repeat(101) +' end']) test(title,({},info)=>{
        appendFileSync('seen',basename(info.outputDir)+'\\n');
      });`,
  });
  const r = p.run('--reporter=json','--workers=1');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  const long = 'one_2-Trim-aaaaaaaaaaaaaaa-4f99e-aaaaaaaaaaaaaaaaaaaaaaa-end-Web-Kit';
  assert.deepEqual(p.read('seen').trim().split('\n').sort(),[
    'one_2-こんにちは世界-Web-Kit','one_2-こんにちは世界-Web-Kit-repeat1',long,long+'-repeat1',
  ].sort());
});

test('outputPath joins segments before checking containment and identifies the rejected path', t => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('paths',({},info)=>{
        expect(()=>info.outputPath('..','foo')).toThrow(
          'The outputPath is not allowed outside of the parent directory. Please fix the defined path.\\n\\n\\toutputPath: ../foo');
        expect(info.outputPath('a','..')).toBe(info.outputDir);
        expect(info.outputPath('a','/b')).toBe(info.outputDir+'/a/b');
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.results[0]?.errors));
});

test('renaming a native assignment error preserves the mapped position', t => {
  const p = project(t,{
    'package.json':'{"type":"commonjs"}',
    'case.spec.js':`const foo=1;
try {
foo    = 2;
} catch(e) { e.name='CustomError'; throw e; }`,
  });
  const r = p.run('--list','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.errors[0].location,{file:resolve(p.cwd,'case.spec.js'),line:3,column:4});
});

test('stack formatting does not invoke user instance checks', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test('stack',()=>{
        const e = Error('ordinary');
        let seen = false;
        Object.defineProperty(TypeError,Symbol.hasInstance,{
          configurable:true,value(x){if(x===e)seen=true;return false}
        });
        try { void e.stack; } finally { delete TypeError[Symbol.hasInstance]; }
        if(seen)throw Error('unexpected instanceof');
      });`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.results[0]?.errors));
});

test('declaration and annotation locations survive a short user stack limit', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
Error.stackTraceLimit=3;
test('one',{annotation:{type:'issue'}},()=>{});
Error.stackTraceLimit=0;
test('two',{annotation:{type:'issue'}},()=>{});
if (Error.stackTraceLimit!==0) throw Error('stack limit changed');`,
  });
  const r = p.run('--reporter=json','case.spec.ts:3','case.spec.ts:5');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(r.suites[0].specs.map(s=>[s.line,s.tests[0].annotations[0].location.line]),[[3,3],[5,5]]);
});

test('distinct directory entries with equivalent names retain separate shard order', t => {
  const p = project(t, {
    'a/z.spec.ts': `import {test} from '@playwright/test';test('first',()=>{});`,
    'a\u200b/a.spec.ts': `import {test} from '@playwright/test';test('second',()=>{});`,
  });
  const r = p.run('--workers=1','--shard=1/2','--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(r.results.map(a=>a.title),['first']);
});

test('shards follow directory traversal for discovered and explicitly selected files', t => {
  const p = project(t, {
    'a/z.spec.ts': `import {test} from '@playwright/test';test('nested',()=>{});`,
    'a.spec.ts': `import {test} from '@playwright/test';test('sibling',()=>{});`,
  });
  for (const paths of [['a/z.spec.ts','a.spec.ts'],['a.spec.ts','a/z.spec.ts'],[]]) {
    const r = p.run('--workers=1','--shard=1/2','--reporter=json',...paths);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.deepEqual(r.results.map(a=>a.title),['nested']);
  }
});

test('test list filters exact root-relative files before evaluating their declarations', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {testDir:'tests'}`,
    'tests/a.spec.ts': `import {test} from '@playwright/test';test('picked',()=>{});`,
    'tests/sub/a.spec.ts': `throw Error('unexpected import');`,
    'items': 'a.spec.ts',
    'compact': 'a.spec.ts>picked',
    'empty': '# no selected files',
  });
  for (const name of ['items','compact','empty']) {
    const r = p.run('--reporter=json','--test-list='+name);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.deepEqual(r.results.map(a=>a.title),name==='empty' ? [] : ['picked']);
  }
  const inverted = p.run('--reporter=json','--test-list-invert=items');
  assert.equal(inverted.code,1);
  assert.match(inverted.errors[0].message,/unexpected import/);
});

test('a valid test list can select no tests, but malformed project names are errors', t => {
  const p = project(t, {
    'a.spec.ts': `import {test} from '@playwright/test';test('picked',()=>{});`,
    'items': 'a.spec.ts',
    'empty': '# no matches',
    'bad': '[bad > a.spec.ts',
  });
  for (const flag of ['--test-list=empty','--test-list-invert=items']) {
    const r = p.run('--reporter=json',flag);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.deepEqual(r.results,[]);
  }
  const invalid = p.run('--reporter=json','--test-list=bad');
  assert.equal(invalid.code,1);
  assert.match(invalid.errors[0].message,/bad: Cannot read test list file: Malformed test description: \[bad > a.spec.ts/);
});

test('grep matches the complete title and respects explicit regular expression flags', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'setup',testMatch:'setup.ts'},{name:'main',dependencies:['setup']},
    ]}`,
    'setup.ts': `import {test} from '@playwright/test';test('seed',()=>{});`,
    'case.spec.ts': `import {test} from '@playwright/test';
      test.describe('group @suite',{tag:'@outer'},()=>{
        test('body @title',{tag:'@test'},()=>{});
      });`,
  });
  const run = (...args) => p.run('--workers=1','--project=main','--reporter=json',...args);
  assert.equal(run('-g','^seed$').code,1);
  assert.equal(run('-g','/BODY/').code,1);
  assert.equal(run('-g','BODY','-G','/body/').code,1);
  for (const grep of ['seed','BODY','/BoDy/i','^main case.spec.ts group @suite @outer body @title @test$']) {
    const r = run('-g',grep);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    assert.deepEqual(r.results.map(a=>a.title),grep==='seed' ? ['seed'] : ['seed','body @title']);
  }
});

test('list falls back to terminal output for the null reporter', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';test('one',()=>{});`,
  });
  const r = spawnSync(process.execPath,[resolve('src/runner.ts'),'--list','--reporter=null'],{cwd:p.cwd,encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/Listing tests:\n  case.spec.ts:1:\d+ › one\nTotal: 1 test in 1 file/);
});

test('file, suite and test positions form a union without duplicate declarations', t => {
  const p = project(t, {
    'package.json': '{"type":"commonjs"}',
    'case.spec.ts': `import {test} from '@playwright/test';
test.describe('group',()=>{
  test('one',()=>{});test('other',()=>{});
  test('two',()=>{});
});
test('outside',()=>{});`,
    'another.spec.ts': `import {test} from '@playwright/test';test('first',()=>{});`,
  });
  function selected(...args) {
    const r = p.run('--workers=1','--reporter=json',...args);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    return r.results.map(a=>a.title);
  }
  assert.deepEqual(selected('case.spec.ts:3:7'),['one']);
  assert.deepEqual(selected('case.spec.ts:2:6'),['one','other','two']);
  assert.deepEqual(selected('case.spec.ts:3:9999','case.spec.ts:4'),['two']);
  assert.deepEqual(selected('case.spec.ts:4','case.spec.ts'),['one','other','two','outside']);
  assert.deepEqual(selected('case.spec.ts:6','case.spec.ts:4','another.spec.ts'),['first','two','outside']);
});

test('forbidden focus identifies each suite and test with the selected config or CLI flag', t => {
  const p = project(t, {
    'config.cjs':`module.exports={testDir:'spec',forbidOnly:true,projects:[{name:'abc'}]};`,
    'spec/case.spec.ts':`import {test} from '@playwright/test';
test.only('a',()=>{});
test.describe.only('group',()=>{
  test('b',()=>{});
  test.only('c',()=>{});
});`,
  });
  const run = (...args) => p.run('--config=config.cjs','--reporter=json',...args);
  const messages = source => ['group','group c','a'].map(title =>
    `Error: item focused with '.only' is not allowed due to the ${source}: "case.spec.ts ${title}"`);
  const config = run();
  assert.equal(config.code,1);
  assert.deepEqual(config.errors.map(e=>e.message),messages("'forbidOnly' option in '../config.cjs'"));
  assert.deepEqual(config.errors.map(e=>e.location.line),[3,5,2]);
  assert.deepEqual(config.results,[]);
  const cli = run('--forbid-only','--list','--repeat-each=2');
  assert.equal(cli.code,1);
  const expected = messages("'--forbid-only' CLI flag");
  assert.deepEqual(cli.errors.map(e=>e.message),[...expected,...expected]);
});

test('nested focus narrows only the containing suite after grep and line selection', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
test.describe.only('left',()=>{
  test('ordinary',()=>{});
  test.describe.only('inner',()=>{
    test('omitted',()=>{});
    test.fail.only('expected',()=>{throw Error('known')});
  });
  test.only('another',()=>{});
});
test.describe.only('right',()=>{test('in suite',()=>{})});
test('outside',()=>{});`,
  });
  function selected(...args) {
    const r = p.run('--workers=1','--reporter=json',...args);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    return r.results.map(a=>a.title);
  }
  assert.deepEqual(selected(),['expected','another','in suite']);
  assert.deepEqual(selected('-g','omitted|ordinary|in suite'),['omitted','in suite']);
  assert.deepEqual(selected('--forbid-only','-g','outside'),['outside']);
  assert.deepEqual(selected('case.spec.ts:11'),['outside']);
});

test('list includes unfocused siblings without running them', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.only('chosen',()=>{throw Error('must not run')});
      test('ordinary',()=>{});`,
  });
  const r = p.run('--list','--reporter=json');
  assert.equal(r.code,0);
  assert.deepEqual(r.suites[0].specs.map(s=>s.title),['chosen','ordinary']);
  assert.deepEqual(r.results,[]);
  assert.equal(r.stats.skipped,2);
});

test('focus in a prerequisite participates only when it passes the selection filters', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'setup',testMatch:'setup.ts'},{name:'main',dependencies:['setup']},
    ]}`,
    'setup.ts': `import {test} from '@playwright/test';test.only('focus',()=>{});test('other',()=>{});`,
    'case.spec.ts': `import {test} from '@playwright/test';test('main',()=>{});`,
  });
  const titles = (...args) => {
    const r = p.run('--workers=1','--project=main','--reporter=json',...args);
    assert.equal(r.code,0,JSON.stringify(r.errors));
    return r.results.map(a=>a.title);
  };
  assert.deepEqual(titles(),['focus']);
  assert.deepEqual(titles('case.spec.ts'),['focus','other','main']);
  assert.deepEqual(titles('--forbid-only','-g','main'),['focus','other','main']);
});

test('reused immutable annotations belong to each test declaration in CommonJS and ESM', t => {
  for (const type of ['module','commonjs']) {
    const p = project(t, {
      'package.json': JSON.stringify({type}),
      'case.spec.ts': `import {test} from '@playwright/test';
const issue=Object.freeze({type:'issue',description:'abc'});
test('one',{annotation:issue},()=>{});
test('two',{annotation:issue},()=>{});
test.skip('three',{annotation:issue},()=>{});
test('four',{annotation:{type:'link',location:{file:'other',line:1,column:2}}},()=>{});`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.equal(r.code,0,JSON.stringify(r.errors));
    const column = type === 'module' ? 1 : 5;
    assert.deepEqual(r.suites[0].specs.map(s=>s.tests[0].annotations.map(a=>[a.type,a.location.line,a.location.column])),[
      [['issue',3,column]], [['issue',4,column]], [['issue',5,6],['skip',5,6]], [['link',6,column]],
    ]);
  }
});

test('a skip after a modifier failure leaves the original error unexpected', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({item:1});
      test.skip(({item})=>{throw Error('boom')});
      test.fail(({item})=>true);
      test.beforeEach(()=>test.skip());
      test('case',()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.stats.unexpected,1);
  assert.equal(r.suites[0].specs[0].tests[0].expectedStatus,'skipped');
  assert.equal(r.results[0].status,'failed');
  assert.deepEqual(r.results[0].errors,[{message:'boom'}]);
  assert.deepEqual(r.results[0].annotations.map(a=>a.type),['fail','skip']);
});

test('caught skip and fixme change the expectation immediately and take priority over fail', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      for(const method of ['skip','fixme']) for(const owner of ['test','info'])
        test(owner+method,({},info)=>{
          try {(owner==='test'?test:info)[method](true,'stop')} catch {}
          console.log(info.status,info.expectedStatus);
          test.fail();
          throw Error('oops');
        });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.stats.unexpected,4);
  for (const spec of r.suites[0].specs) {
    assert.equal(spec.tests[0].expectedStatus,'skipped');
    assert.equal(spec.tests[0].results[0].stdout[0].text.trim(),'passed skipped');
  }
});

test('modifier deadlines use the registration and continue hooks with remaining time', t => {
  for (const [type,params,events] of [
    ['skip','{}',['beforeAll','afterAll']],
    ['fixme','{item}',['beforeAll','afterEach','afterAll']],
  ]) {
    const p = project(t, {
      'case.spec.ts': `import {test as base} from '@playwright/test';
const test=base.extend({item:1});
test.${type}(async(${params})=>new Promise(()=>{}));
for(const hook of ['beforeAll','beforeEach','afterEach','afterAll'])test[hook](()=>console.log(hook));
test('case',()=>console.log('body'));`,
    });
    const r = p.run('--timeout=300','--reporter=json');
    assert.equal(r.code,1);
    const [a] = r.results;
    assert.equal(a.status,'timedOut');
    assert.deepEqual(a.errors,[{message:`"${type}" modifier timeout of 300ms exceeded.`}]);
    assert.deepEqual(a.error.location,{file:resolve(p.cwd,'case.spec.ts'),line:3,column:6});
    assert.deepEqual(a.stdout.map(o=>o.text.trim()),events);
  }
});

test('a throwing worker modifier allows remaining suite hooks but blocks the suite', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.skip(()=>{throw Error('modifier')});
      for(const hook of ['beforeAll','beforeEach','afterEach','afterAll'])test[hook](()=>console.log(hook));
      test('first',()=>console.log('body'));
      test('second',()=>console.log('body'));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex]),[['failed',0],['skipped',-1]]);
  assert.deepEqual(r.results[0].errors,[{message:'modifier'}]);
  assert.deepEqual(r.results[0].stdout.map(o=>o.text.trim()),['beforeAll','afterAll']);
});

test('beforeAll annotations and expectations carry through the active suite only', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.describe('blocked',()=>{
        test.beforeAll(()=>test.skip(true,'why'));
        for(const name of ['a','b'])test(name,()=>{throw Error('unreachable')});
      });
      test.describe('known',()=>{
        test.beforeAll(({},info)=>{
          info.annotations.push({type:'issue',description:'abc'});
          test.fail(true,'broken');
        });
        for(const name of ['c','d'])test(name,()=>{throw Error('body')});
      });
      test('outside',()=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,0);
  const rows = r.results.map(a=>[a.status,a.annotations.map(o=>[o.type,o.description])]);
  const skip = ['skipped',[['skip','why']]], fail = ['failed',[['issue','abc'],['fail','broken']]];
  assert.deepEqual(rows,[skip,skip,fail,fail,['passed',[]]]);
  assert.equal(r.stats.expected,3);
});

test('runtime modifiers reject predicates and nested declarations before changing expectations', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      for (const kind of ['skip','fixme','fail','slow']) {
        test(kind+' condition',()=>test[kind](()=>false));
        test(kind+' body',()=>test[kind]('nested',()=>{}));
      }`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(r.stats.unexpected,8);
  for (const a of r.results) {
    assert.equal(a.status,'failed');
    assert.deepEqual(a.annotations,[]);
    const [kind,form] = a.title.split(' ');
    assert.equal(a.error.message.split('\n')[0], form === 'condition'
      ? `Error: test.${kind}() with a function can only be called inside describe block`
      : 'Error: It looks like you are calling test.skip() inside the test and pass a callback.');
    assert.equal(a.error.location.line, form === 'condition' ? 3 : 4);
  }
});

test('a cached worker setup failure cannot satisfy a second expected failure', t => {
  for (const auto of [false,true]) {
    const p = project(t, {
      'case.spec.ts': `import {test as base} from '@playwright/test';
        import {appendFileSync} from 'node:fs';
        const note=s=>appendFileSync('events',s+';');
        let calls=0;
        const test=base.extend({
          bad:[async({},use)=>{note('setup');if(!calls++)throw Error('setup');await use(1)},{scope:'worker',auto:${auto}}],
          dep:async({bad},use)=>{note('dep');await use(bad)},
        });
        test.fail('first',({bad})=>note('first'));
        test('other',()=>note('other'));
        test.fail('second',({dep})=>note('second'));`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.equal(r.code,1);
    assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex,a.errors.map(e=>e.message)]),[
      ['failed',0,['setup']],['passed',0,[]],['passed',0,[]],
    ]);
    assert.equal(p.read('events'),'setup;other;');
  }
});

test('a skipped worker fixture prevents a second body from receiving unavailable parameters', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({gate:[async({},use)=>base.skip(),{scope:'worker'}]});
      test('a',({gate})=>console.log('a'));
      test('b',({gate})=>console.log('b'));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,0);
  assert.deepEqual(r.results.map(a=>[a.status,a.workerIndex,a.stdout,a.errors]),[
    ['skipped',0,[],[]],['passed',0,[],[]],
  ]);
});

test('a failed automatic dependency does not prevent a later independent suite hook', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({
        bad:[async({},use)=>{throw Error('setup')},{scope:'worker'}],
        autoDep:[async({bad},use)=>use(1),{auto:'all-hooks-included'}],
      });
      test.beforeAll(()=>console.log('first'));
      test.beforeAll(()=>console.log('second'));
      test('a',()=>console.log('a'));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results[0].errors,[{message:'setup'}]);
  assert.deepEqual(r.results[0].stdout,[{text:'second\n'}]);
});

test('a timed out fixture does not restart or exhaust the beforeEach deadline', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const note=s=>appendFileSync('events',s+';');
      const test=base.extend({pending:[async({},use)=>{note('setup');await new Promise(()=>{})},{timeout:100}]});
      test.beforeEach(({pending})=>note('first'));
      test.beforeEach(({pending})=>note('second:'+pending));
      test.beforeEach(()=>note('later'));
      test.afterEach(({pending})=>note('after:'+pending));
      test('case',()=>note('body'));`,
  });
  const r = p.run('--reporter=json','--timeout=500');
  assert.equal(r.code,1);
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors,[{message:'Fixture "pending" timeout of 100ms exceeded during setup.'}]);
  assert.equal(p.read('events'),'setup;second:null;later;after:null;');
});

test('an unhandled beforeEach rejection is recorded once before the remaining hooks run', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const note=s=>appendFileSync('events',s+';');
      test.beforeEach(async()=>{Promise.reject(Error('setup'));await new Promise(()=>{})});
      test.beforeEach(({},i)=>note('later:'+i.errors.length));
      test.afterEach(()=>note('cleanup'));
      test('case',()=>note('body'));`,
  });
  const r = p.run('--reporter=json','--timeout=500');
  assert.equal(r.code,1);
  assert.deepEqual(r.results[0].errors,[{message:'setup'}]);
  assert.equal(p.read('events'),'later:1;cleanup;');
});

test('an afterEach exit is reported once and prevents the following hook', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      test.afterEach(()=>process.exit(17));
      test.afterEach(()=>{throw Error('later')});
      test('case',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results[0].errors,[{message:'worker process exited unexpectedly (code=17, signal=null)'}]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_after_each_skip
test('after hooks retain explicit skips and report subsequent fixture errors separately', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({item:async({},use)=>{await use(1);throw Error('teardown')}});
      test.describe('a',()=>{
        test.afterEach(()=>test.skip());
        test.afterEach(()=>{throw Error('later')});
        test('first',()=>{});
      });
      test.describe('b',()=>{
        test.afterAll(()=>test.skip());
        test('second',()=>{});
      });
      test.describe('c',()=>{
        test.afterAll(({item})=>test.skip());
        test('third',()=>{});
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.status,a.errors.map(e=>e.message)]),[
    ['skipped',[]],['skipped',[]],['failed',['teardown']],
  ]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('the first registration of a reused hook owns its timeout location', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
const hook=()=>new Promise(()=>{});
test.beforeEach('first',hook);
test.beforeEach('second',hook);
test('case',()=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=200');
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].error.location,{file:resolve(p.cwd,'case.spec.ts'),line:3,column:6});
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('independent fixture deadlines point to their own registration inside a hook and an override', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const t=base.extend({item:[async({},use)=>{await use(1);await new Promise(()=>{})},{timeout:100}]});
const test=t.extend({item:async({item},use)=>use(item)});
test('direct',({item})=>{});
test.describe('group',()=>{
  test.beforeAll(({item})=>{});
  test('from hook',()=>{});
});`,
  });
  const r = p.run('--workers=1','--reporter=json','--timeout=500');
  assert.deepEqual(r.results.map(a=>a.status),['timedOut','timedOut']);
  for (const a of r.results) {
    assert.deepEqual(a.error.location,{file:resolve(p.cwd,'case.spec.ts'),line:2,column:14});
    assert.deepEqual(a.errors,[{message:'Fixture "item" timeout of 100ms exceeded during teardown.'}]);
  }
});

test('a suite hook and its blocked fixture report the shared deadline once', t => {
  for (const kind of ['beforeAll','afterAll']) {
    const p = project(t, {
      'case.spec.ts': `import {test as base} from '@playwright/test';
        const test=base.extend({item:async({},use)=>{await new Promise(()=>{});await use(1)}});
        test.${kind}(({item})=>{});
        test('case',()=>{});`,
    });
    const r = p.run('--timeout=300','--reporter=json');
    assert.equal(r.code,1);
    assert.equal(r.results[0].status,'timedOut');
    assert.deepEqual(r.results[0].errors,[{message:`"${kind}" hook timeout of 300ms exceeded.`}]);
  }
});

test('automatic setup released in cleanup cannot resume the expired hook or its dependencies', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';import fs from 'node:fs';
      let release;
      const log=s=>fs.appendFileSync('events',s+';');
      const test=base.extend({
        item:[async({},use)=>{log('setup');await new Promise(r=>release=r);await use(1);log('dispose')},{auto:true}],
        dependency:async({},use)=>{log('dependency');await use(1)},
      });
      test.beforeEach(({dependency})=>log('late'));
      test.afterEach(async()=>{log('after');release();await new Promise(r=>setImmediate(r))});
      test('active',()=>log('body'));`,
  });
  const r = p.run('--timeout=300','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(p.read('events'),'setup;after;dispose;');
  assert.deepEqual(r.results[0].errors,[{message:'Test timeout of 300ms exceeded while running "beforeEach" hook.'}]);
});

test('a timed-out beforeEach released by cleanup cannot start another hook', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
import {appendFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
const log=s=>appendFileSync('events',s);
let release;
test.beforeEach(async()=>{log('before;');await new Promise(r=>release=r)});
test.beforeEach(()=>log('later;'));
test.afterEach(async()=>{log('after;');release();await setImmediate()});
test('body',()=>log('body;'));`,
  });
  const r = p.run('--timeout=200','--reporter=json');
  assert.equal(r.code,1);
  assert.equal(p.read('events'),'before;after;');
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].error.location,{file:resolve(p.cwd,'case.spec.ts'),line:6,column:6});
});

test('suite hooks use the project timeout and report the declaration after a test changes its limit', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {timeout:200};`,
    'case.spec.ts': `import {test} from '@playwright/test';
test.describe('before',()=>{
  test.describe.configure({timeout:600});
  test.beforeAll(()=>new Promise(()=>{}));
  test('first',()=>{});
});
test.describe('after',()=>{
  test.afterAll(()=>new Promise(()=>{}));
  test('second',()=>test.setTimeout(600));
});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>a.status),['timedOut','timedOut']);
  for (const [index,kind] of ['beforeAll','afterAll'].entries()) {
    const {error} = r.results[index];
    assert.ok(error.message.includes(`"${kind}" hook timeout of 200ms exceeded.`),error.message);
    assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.ts'),line:index ? 8 : 4,column:8});
  }
});

test('a worker fixture gets its own project deadline even inside a shorter test', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {timeout:300};`,
    'case.spec.ts': `import {test as base} from '@playwright/test';
const test=base.extend({item:[async({},use)=>new Promise(()=>{}),{scope:'worker'}]});
test.describe.configure({timeout:100});
test('worker',({item})=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,1);
  const [a] = r.results;
  assert.equal(a.status,'timedOut');
  assert.match(a.error.message,/Fixture "item" timeout of 300ms exceeded during setup\./);
  assert.equal(a.error.location.line,2);
});

test('time spent in suite hooks and independently timed fixtures is excluded from reported duration', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const test=base.extend({item:[async({},use)=>new Promise(()=>{}),{timeout:400}]});
test.describe('suite',()=>{
  test.beforeAll(()=>{test.setTimeout(400);return new Promise(()=>{})});
  test('first',()=>{});
});
test('second',({item})=>{});
test('third',()=>{test.setTimeout(200);return new Promise(()=>{})});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>a.status),['timedOut','timedOut','timedOut']);
  const [hook,fixture,body] = r.results;
  assert.ok(hook.duration < 300,hook.duration);
  assert.ok(fixture.duration < 300,fixture.duration);
  assert.ok(body.duration >= 190,body.duration);
});

test('shared teardown uses the larger project budget after the test shortens its timeout', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const test=base.extend({item:async({},use)=>{await use();await new Promise(()=>{})}});
      test('case',({item})=>test.setTimeout(100));`,
  });
  const r = p.run('--reporter=json','--timeout=400');
  assert.equal(r.results[0].status,'timedOut');
  assert.deepEqual(r.results[0].errors,[{message:'Tearing down "item" exceeded the test timeout of 400ms.'}]);
});

test('afterEach can disable and reset the active timeout for hooks and shared fixtures', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const test=base.extend({item:async({},use)=>{await use();await new Promise(()=>{})}});
      test.afterEach(()=>test.setTimeout(0));
      test.afterEach(({},info)=>{
        test.setTimeout(150);
        if(info.title==='hook')return new Promise(()=>{});
      });
      test('hook',()=>{});
      test('fixture',({item})=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=400');
  assert.deepEqual(r.results.map(a=>a.status),['timedOut','timedOut']);
  assert.deepEqual(r.results.flatMap(a=>a.errors.map(e=>e.message)),[
    'Test timeout of 150ms exceeded while running "afterEach" hook.',
    'Tearing down "item" exceeded the test timeout of 150ms.',
  ]);
});

test('wall clock changes during afterEach do not exhaust shared cleanup time', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const test=base.extend({item:async({},use)=>{await use();appendFileSync('seen','cleanup')}});
      const now=Date.now;
      test.afterEach(()=>{appendFileSync('seen','after;');Date.now=()=>now()+1000});
      test.afterAll(()=>{Date.now=now});
      test('case',({item})=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=300');
  assert.equal(r.code,0);
  assert.equal(p.read('seen'),'after;cleanup');
});

test('afterEach timeout consumes the shared fixture budget', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const test=base.extend({item:async({},use)=>{await use();appendFileSync('seen','cleanup')}});
      test.afterEach(async()=>{appendFileSync('seen','after');await new Promise(()=>{})});
      test('case',({item})=>{});`,
  });
  const r = p.run('--reporter=json','--timeout=300');
  assert.equal(r.results[0].status,'timedOut');
  assert.equal(p.read('seen'),'after');
});

test('a load retry containing only static skips keeps its retry number without starting a worker', t => {
  for (const retryStrategy of ['immediate','deferred']) {
    const p = project(t, {
      'playwright.config.ts': `export default {use:{foo:2},retryStrategy:'${retryStrategy}'};`,
      'case.spec.js': `import {test as base} from '@playwright/test';
        const test=base.extend({foo:1});
        test('first',()=>{});
        test.describe('more',()=>{
          test.describe.configure({retries:1});
          test.skip('second',()=>{});
        });`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex,a.retry]),[
      ['first','failed',-1,0],['second','skipped',-1,0],['second','skipped',-1,1],
    ]);
  }
});

test('explicit option conflicts fail collection at the overriding declaration', t => {
  for (const [base, override, previous] of [
    ['[1,{option:true}]','[2,{option:false}]',true],
    ['1','[2,{option:true}]',false],
  ]) {
    const p = project(t, {
      'case.spec.js': `import {test as base} from '@playwright/test';
const first=base.extend({item:${base}});
const test=first.extend({item:${override}});
test('unused',()=>{});`,
    });
    const r = p.run('--reporter=json');
    assert.deepEqual(r.results,[]);
    assert.deepEqual(r.errors.map(e=>e.message),[
      `Fixture "item" has already been registered as a { option: ${previous} } fixture defined in case.spec.js:2:18.`,
    ]);
    assert.equal(r.errors[0].location.line,3);
  }
});

test('an explicit non-option cannot replace a built-in worker option', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({headless:[async({},use)=>use(true),{scope:'worker',option:false}]});
      test('unused',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results,[]);
  assert.match(r.errors[0].message,/Fixture "headless" has already been registered as a \{ option: true \} fixture/);
});

test('context reuse overrides inherit their worker scope', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      const test=base.extend({reuseContext:false,wk:[({reuseContext},use)=>use(reuseContext),{scope:'worker'}]});
      test('value',({wk})=>expect(wk).toBe(false));`,
  });
  assert.equal(p.run('--reporter=json').code,0);
});

test('fixture dependency diagnostics use the registration site, boxing and legal scope edges', t => {
  for (const [source, expected] of [
    ['const test=base.extend({launchOptions:({channel},use)=>use({})});',
      'Fixtures "launchOptions" -> "launchOptions" form a dependency cycle: case.spec.js:2:17 -> case.spec.js:2:17'],
    ['const test=base.extend({launchOptions:({headless},use)=>use({})});',
      'Fixtures "launchOptions" -> "headless" form a dependency cycle: case.spec.js:2:17 -> <builtin>'],
    ['const test=base.extend({contextOptions:({viewport},use)=>use({})});',
      'Fixtures "contextOptions" -> "contextOptions" form a dependency cycle: case.spec.js:2:17 -> case.spec.js:2:17'],
    [`const f=({b},use)=>use(b);
const test=base.extend({a:f,b:({a},use)=>use(a)});
base.extend({c:f});`,
      'Fixtures "a" -> "b" -> "a" form a dependency cycle: case.spec.js:3:17 -> case.spec.js:3:17 -> case.spec.js:3:17'],
    [`const test=base.extend({a:[({b},use)=>use(b),{scope:'worker'}],b:({a},use)=>use(a)});`,
      'worker fixture "a" cannot depend on a test fixture "b" defined in case.spec.js:2:17.'],
  ]) {
    const p = project(t, {
      'case.spec.js': `import {test as base} from '@playwright/test';\n${source}\ntest('ok',()=>{});`,
    });
    const r = p.run('--reporter=json');
    assert.deepEqual(r.results,[]);
    assert.deepEqual(r.errors.map(e=>e.message),[expected]);
  }
});

test('CommonJS declaration locations distinguish imported calls, methods and shadowed locals', t => {
  const spec = `import {test as base} from '@playwright/test';
  base('plain',()=>{});
  const local=base.extend({});
  function nested(base) {base('shadow',()=>{})}
  nested(local);
  base  ('outer',()=>{});
  base.describe('suite',()=>{base('inner',()=>{})});
  base.skip('method',()=>{});`;
  for (const type of ['commonjs','module']) {
    const p = project(t, {'package.json':JSON.stringify({type}),'case.spec.ts':spec});
    const r = p.run('--reporter=json');
    assert.equal(r.code, 0);
    const imported = type === 'commonjs' ? 4 : 0;
    const [file] = r.suites;
    assert.deepEqual([...file.specs,...file.suites[0].specs].map(s => [s.title,s.line,s.column]), [
      ['plain',2,3+imported],['shadow',4,26],['outer',6,3+imported],['method',8,8],['inner',7,30+imported],
    ]);
  }
});

test('project dependency cycles produce the stock diagnostic before discovery', t => {
  for (const field of ['dependencies','teardown']) {
    const edge = name => field === 'dependencies' ? [name] : name;
    const p = project(t, {
      'playwright.config.ts': 'export default '+JSON.stringify({projects:[
        {name:'A',[field]:edge('B')}, {name:'B',[field]:edge('A')},
      ]}),
      'case.spec.ts': `throw Error('collected')`,
    });
    const r = p.run('--reporter=json');
    assert.equal(r.code, 1);
    assert.equal(r.errors[0].message, 'Circular dependency detected between projects.');
    assert.deepEqual(r.results, []);
  }
});

test('project filters and dependencies inherit the top-level project name', t => {
  for (const projects of ['', "projects:[{}, {name:'app', dependencies:['desktop']}]"]) {
    const p = project(t, {
      'playwright.config.ts': `export default {name:'desktop', ${projects}}`,
      'a.spec.ts': `import {test} from '@playwright/test';
        test('identity', ({}, info) => console.log(info.project.name));`,
    });
    const report = p.run('--reporter=json', projects ? '--project=app' : '--project=desktop');
    assert.equal(report.code, 0, JSON.stringify(report.errors));
    const expected = projects ? ['desktop', 'app'] : ['desktop'];
    assert.deepEqual(report.results.map(r => r.stdout[0].text.trim()), expected);
    assert.deepEqual(report.suites[0].specs[0].tests.map(r => r.projectId), expected);
  }
});

test('ambiguous teardown names fail before teardown edge validation', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'B', dependencies:['D']}, {name:'B'}, {name:'D'}, {name:'A', teardown:'B'}
    ]}`,
    'a.spec.ts': `import {test} from '@playwright/test'; test('never', () => {});`,
  });
  const report = p.run('--reporter=json');
  assert.equal(report.code, 1);
  assert.match(report.errors[0].message, /Project teardowns should have unique names, reading B/);
});

test('dependency and teardown references require a unique project name', t => {
  for (const reference of ["dependencies:['shared']", "teardown:'shared'"]) {
    const p = project(t, {
      'playwright.config.ts': `export default {projects:[
        {name:'shared'}, {name:'shared'}, {name:'other', ${reference}}
      ]}`,
      'a.spec.ts': `import {test} from '@playwright/test'; test('never', () => {});`,
    });
    for (const args of [[], ['--no-deps']]) {
      const report = p.run('--reporter=json', ...args);
      assert.equal(report.code, 1);
      assert.equal(report.results.length, 0);
      assert.match(report.errors[0].message, /should have unique names, reading shared/);
    }
  }
});

test('teardown projects cannot be dependency sources or targets', t => {
  for (const [name, message] of [
    ['B', 'Teardown project B must not have dependencies'],
    ['C', 'Project C must not depend on a teardown project B'],
  ]) {
    const p = project(t, {
      'playwright.config.ts': `export default {projects:[
        {name:'A', teardown:'B'}, {name:'B', dependencies:${name === 'B' ? "['C']" : '[]'}},
        {name:'C', dependencies:${name === 'C' ? "['B']" : '[]'}}
      ]}`,
      'a.spec.ts': `import {test} from '@playwright/test'; test('never', () => {});`,
    });
    const report = p.run('--reporter=json', '--project=A');
    assert.equal(report.code, 1);
    assert.equal(report.results.length, 0);
    assert.ok(report.errors[0].message.includes(message));
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('concurrent test ID settings stay local to each worker across hooks and nested locators', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {
      fullyParallel:true, timeout:10000, globalSetup:'./setup.ts',
      use:{ testIdAttribute:'data-primary,data-alt', locale:process.env.SETUP_VALUE ? 'changed' : 'fr' }
    }`,
    'setup.ts': `import {appendFileSync} from 'node:fs';
      export default () => {
        process.env.SETUP_VALUE = 'ready';
        appendFileSync('setup-log','start');
        return () => appendFileSync('setup-log','end');
      }`,
    'a.spec.ts': `import {test as base, expect} from '@playwright/test';
      for (const name of ['one', 'two']) {
        const test = name === 'one' ? base : base.extend({
          testIdAttribute: async ({},use) => use('data-custom')
        });
        test.describe(name, () => {
          const expected = name === 'one' ? ['one', 'alt'] : ['two'];
          test.beforeEach(async ({ page }) => {
            await page.setContent('<main><i data-primary="x">one</i><i data-alt="x">alt</i><i data-custom="x">two</i><i data-testid="x">wrong</i></main>');
            expect(await page.getByTestId('x').allTextContents()).toEqual(expected);
          });
          test('scoped', async ({page, locale}) => {
            const channel = new BroadcastChannel('both-pages-ready');
            try {
              await new Promise(resolve => {
                channel.onmessage = () => { channel.postMessage('ack'); resolve(); };
                channel.postMessage('ready');
              });
            } finally { channel.close(); }
            expect(process.env.SETUP_VALUE).toBe('ready');
            expect(locale).toBe('fr');
            expect(await page.getByTestId('x').allTextContents()).toEqual(expected);
            expect(await page.locator('main').getByTestId(/^x$/).allTextContents()).toEqual(expected);
          });
        });
      }`,
  });
  const r = p.run('--reporter=json', '--workers=2');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(r.results.length, 2);
  assert.equal(r.peakOverlap, 2);
  assert.equal(p.read('setup-log'), 'startend');
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('default test IDs override module settings and custom locators retain their original scope', t => {
  const p = project(t, {
    'a.spec.ts': `import {test, expect, selectors} from '@playwright/test';
      selectors.setTestIdAttribute('data-module');
      test('capture', async ({page}) => {
        await page.setContent('<main data-testid="x"><i data-custom="a\\'b >> c">ok</i></main>');
        const root = page.getByTestId('x');
        expect(await root.count()).toBe(1);
        selectors.setTestIdAttribute('data-custom');
        const item = root.getByTestId("a'b >> c");
        selectors.setTestIdAttribute('data-other');
        expect(await item.locator('..').allTextContents()).toEqual(['ok']);
      });`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code, 0, JSON.stringify(result.results));
});

test('events, navigation, bindings and element handles preserve frame identity and selectors', t => {
  const p = project(t, {
    'a.spec.ts': `import {test, expect} from '@playwright/test';
      test.use({testIdAttribute:'data-custom'});
      test('frames', async ({page}) => {
        const seen = new Set();
        page.on('framenavigated', frame => seen.add(frame));
        await page.exposeBinding('identify', source => { seen.add(source.frame); });
        await page.route('**/start', (route, request) => {
          seen.add(request.frame());
          seen.add(route.request().frame());
          return route.fulfill({contentType:'text/html', body:'<main><i data-custom="x">ok</i></main><iframe></iframe>'});
        });
        const [event, response] = await Promise.all([
          page.waitForEvent('framenavigated'), page.goto('https://frames.test/start')
        ]);
        await page.evaluate(() => window.identify());
        const iframe = await page.locator('iframe').elementHandle();
        const main = page.mainFrame();
        const child = page.frames()[1];
        expect(await iframe.contentFrame() === child).toBe(true);
        for (const frame of [event, response.frame(), response.request().frame(), await iframe.ownerFrame(), ...seen]) {
          expect(frame === main || frame === child).toBe(true);
          if (frame === main) expect(await frame.getByTestId('x').count()).toBe(1);
        }
        const normalized = await page.locator('main').normalize();
        expect(await normalized.getByTestId('x').count()).toBe(1);
      });`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code, 0, JSON.stringify(result.results));
});

test('worker cleanup retains the configured test ID after local fixture disposal', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base, expect} from '@playwright/test';
      const test = base.extend({
        tab:[async ({browser},use) => {
          const tab = await browser.newPage();
          await tab.setContent('<i data-custom="x"></i>');
          try {
            await use(tab);
            expect(await tab.getByTestId('x').count()).toBe(1);
          } finally { await tab.close(); }
        }, {scope:'worker'}]
      });
      test.use({testIdAttribute:'data-custom'});
      test('owns', async ({tab}) => expect(await tab.getByTestId('x').count()).toBe(1));`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code, 0, JSON.stringify(result.errors));
});

test('imperative selectors are local across simultaneous frame, shadow and locator queries', t => {
  const p = project(t, {
    'a.spec.ts': `import {test, expect, selectors} from '@playwright/test';
      for (const name of ['one','two']) {
        test(name, async ({page, playwright}) => {
          const html = '<i data-one="x" data-two="z">one</i><i data-two="x">two</i>';
          await page.setContent('<main></main><iframe></iframe>');
          await page.evaluate(html => document.querySelector('main').attachShadow({mode:'open'}).innerHTML=html, html);
          await page.frames()[1].setContent(html);
          (name === 'one' ? selectors : playwright.selectors).setTestIdAttribute('data-' + name);
          const channel = new BroadcastChannel('selectors-set');
          try {
            await new Promise(resolve => {
              channel.onmessage = () => { channel.postMessage('ack'); resolve(); };
              channel.postMessage('ready');
            });
          } finally { channel.close(); }
          for (const root of [page, page.mainFrame(), page.frames()[1], page.frameLocator('iframe'),
                              ...(await page.locator('main').all())]) {
            expect(await root.getByTestId(/^X$/i).allTextContents()).toEqual([name]);
          }
        });
      }`,
  });
  const r = p.run('--reporter=json', '--fully-parallel', '--workers=2');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(r.peakOverlap, 2);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('action and navigation deadlines follow each test across fixture and manual contexts', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {timeout:90000, use:{trace:'on'}, fullyParallel:true}`,
    'a.spec.ts': `import {test as base} from '@playwright/test';
      const exercise = async page => {
        await page.goto('data:text/html,<button>go</button>');
        await page.getByText('go').click();
      };
      for (const [title, options] of Object.entries({
        defaults: {}, action: {actionTimeout:12345},
        factories: {actionTimeout:async ({},use)=>use(9876), navigationTimeout:async ({},use)=>use(7654)}
      })) {
        const test = base.extend(options);
        test(title, async ({page, browser}) => {
          await exercise(page);
          const manual = await browser.newContext();
          await exercise(await manual.newPage());
          await manual.close();
          const direct = await browser.newPage();
          await exercise(direct);
          await direct.close();
        });
      }`,
  });
  const r = p.run('--reporter=json', '--workers=2');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  const expected = { defaults:[0,0], action:[0,12345], factories:[7654,9876] };
  assert.equal(r.results.length, 3);
  for (const result of r.results) {
    const zip = entries(result.attachments.find(a => a.name === 'trace').path);
    const calls = [...zip].filter(([key]) => key.endsWith('.trace') && key !== 'test.trace')
      .map(([, data]) => data.toString().trim().split('\n').map(JSON.parse)
        .filter(e => e.method === 'goto' || e.method === 'click').map(e => e.params.timeout ?? 0));
    assert.deepEqual(calls, Array(3).fill(expected[result.title]), result.title);
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('worker setup precedes separate timeout fixtures for modifiers, hooks and test bodies', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const log = s => appendFileSync('calls', s);
      const test = base.extend({
        pool:[async ({},use)=>{log('W'); await use(1); log('w');},{auto:true,scope:'worker'}],
        actionTimeout:async ({},use)=>{log('['); await use(1000); log(']');},
      });
      test.describe('conditional', () => {
        test.skip(({browserName})=>{log('guard'); return browserName==='chromium';});
        test('conditional skip', ()=>log('unexpected'));
      });
      test.describe('suite', () => {
        test.beforeAll(()=>log('before'));
        test.afterAll(()=>log('after'));
        test('real', ()=>log('body'));
        test.skip('static skip', ()=>log('unexpected'));
      });`,
  });
  const r = p.run('--reporter=json', '--workers=1');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.deepEqual(r.results.map(result => result.status), ['skipped', 'passed', 'skipped']);
  assert.equal(p.read('calls'), 'W[guard][before][body][after]w');
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('persistent contexts inherit configured action and navigation limits', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{actionTimeout:12345,navigationTimeout:23456,trace:'on'}}`,
    'a.spec.ts': `import {test} from '@playwright/test';
      test('persistent',async({playwright})=>{
        const ctx=await playwright.chromium.launchPersistentContext('');
        try {
          const page=await ctx.newPage();
          await page.goto('data:text/html,<button>go</button>');
          await page.getByText('go').click();
        } finally {await ctx.close();}
      });`,
  });
  const r = p.run('--reporter=json', '--workers=1');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  const zip = entries(r.results[0].attachments.find(a => a.name === 'trace').path);
  const calls = zip.get('0-trace.trace').toString().trim().split('\n').map(JSON.parse);
  assert.equal(calls.find(e => e.method === 'goto').params.timeout, 23456);
  assert.equal(calls.find(e => e.method === 'click').params.timeout, 12345);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('worker teardown does not inherit a completed test’s deadlines', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{actionTimeout:12345,navigationTimeout:23456}}`,
    'a.spec.ts': `import {test as base} from '@playwright/test';
      const test = base.extend({
        probe: [async ({browser},use) => {
          await use(1);
          const ctx = await browser.newContext();
          await ctx.tracing.start();
          try {
            const page = await ctx.newPage();
            await page.goto('data:text/html,<button>go</button>');
            await page.getByText('go').click();
          } finally {
            await ctx.tracing.stop({path:'worker.zip'});
            await ctx.close();
          }
        },{scope:'worker',auto:true}],
      });
      test('probe', () => {});`,
  });
  const r = p.run('--reporter=json', '--workers=1');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  const zip = new Zip([]);
  zip.merge(readFileSync(resolve(p.cwd, 'worker.zip')), 0);
  const calls = entries(zip.finish()).get('0-trace.trace').toString().trim().split('\n').map(JSON.parse);
  assert.equal(calls.find(e => e.method === 'goto').params.timeout, 30000);
  assert.equal(calls.find(e => e.method === 'click').params.timeout, 30000);
});

test('an erased TypeScript import preserves config discovery, list mode and global hooks', t => {
  const p = project(t, {
    'package.json': '{}',
    'my.config.ts': `import * as path from 'node:path';
      module.exports = { testDir: 'cases', globalSetup: './setup', globalTeardown: './teardown' };`,
    'setup.ts': `export default () => {process.env.FROM_SETUP='ready'}`,
    'teardown.ts': `import {appendFileSync} from 'node:fs'; export default () => appendFileSync('hooks','done')`,
    'cases/a.spec.ts': `import {test,expect} from '@playwright/test';
      test('configured', () => expect(process.env.FROM_SETUP).toBe('ready'));`,
    'outside.spec.ts': `throw Error('wrong testDir')`,
  });
  const list = spawnSync(process.execPath, [resolve('src/runner.ts'), '--config=my.config.ts', '--list'],
    {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /configured/);
  const run = p.run('--config=my.config.ts', '--reporter=json');
  assert.equal(run.code, 0, JSON.stringify(run.errors));
  assert.equal(run.results[0].status, 'passed');
  assert.equal(p.read('hooks'), 'done');
});
// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('invalid TypeScript points to the original source line', t => {
  const p = project(t, { 'broken.spec.ts': `const object = {\n  wrong: 'value';\n};` });
  const r = p.run('--reporter=json');
  assert.equal(r.code, 1);
  assert.equal(r.results.length, 0);
  assert.equal(r.errors[0].location?.line, 2);
  assert.match(r.errors[0].snippet, /wrong: 'value';/);
});
// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('fixture option getter errors precede unknown test parameters at the original throw site', t => {
  for (const key of ['scope','timeout','box']) {
    const line = `  bad: [undefined, { get ${key}() { throw new Error('bad ${key}') } }],`;
    const p = project(t, {
      'x.spec.ts': `import {test as base} from '@playwright/test';
const test = base.extend({
${line}
});
test('unrelated', ({missing})=>{});`,
    });
    const r = p.run('--reporter=json');
    assert.equal(r.code, 1);
    assert.deepEqual(r.results, []);
    assert.deepEqual(r.errors.map(e=>e.message), [`Error: bad ${key}`, 'Error: No tests found']);
    assert.deepEqual(r.errors[0].location, {file:resolve(p.cwd,'x.spec.ts'),line:3,column:line.indexOf('new Error')+1});
  }
});

test('fixture option getters run in layer order once per registration in a shared pool', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      let calls=0, options=0;
      const shared=[0,{get box(){++calls;return false},get option(){++options;return true}}];
      const test=base.extend({a:0,b:shared,c:shared}).extend({
        a:[0,{get box(){if(calls!==2||options!==4) throw Error('count '+calls+':'+options);return false}}],
      });
      test('first',()=>{});
      test('second',()=>{});`,
  });
  const r = spawnSync(process.execPath, [resolve('src/runner.ts'),'--list'], {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.equal(r.status, 0, r.stderr+r.stdout);
  assert.match(r.stdout, /first[\s\S]*second/);
});

test('option selection reads the fixture object after registration', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      let reads=0;
      const fixtures={a:[0,{get option(){
        delete fixtures.a;
        if(++reads===2) throw Error('stale');
        return false;
      }}]};
      const test=base.extend(fixtures);
      test('valid',()=>{});`,
  });
  const r = spawnSync(process.execPath, [resolve('src/runner.ts'),'--list'], {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.equal(r.status,0,r.stderr+r.stdout);
  assert.match(r.stdout,/valid/);
});

test('test.use reads each getter for registration and option selection per test', t => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      let reads=0;
      test.use({get value(){if(++reads>4)throw Error('extra');return reads}});
      test('first',({value})=>expect(value).toBe(1));
      test('second',({value})=>expect(value).toBe(3));`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed','passed']);
});

test('each test.use layer completes option selection before the next getter', t => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
      let n=0;
      test.use({get a(){return ++n}});
      test.use({get b(){if(n!==2)throw Error('order');return 0}});
      test('valid',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
});

test('extend reads the live fixture object at collection, after declarations', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base,expect} from '@playwright/test';
      const fixtures={a:[0,{get box(){throw Error('stale')}}]};
      const test=base.extend(fixtures);
      delete fixtures.a;
      test('valid',({added})=>expect(added).toBe(3));
      fixtures.added=3;`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code,0,JSON.stringify(r.errors));
  assert.deepEqual(r.results.map(t=>t.status),['passed']);
});

test('worker fixture pools register options before the first test can mutate later declarations', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      let reads=0,ready=false;
      const fixtures={x:1,get value(){
        if(++reads===2&&!ready)throw Error('order');
        return [0,{get box(){ready=true;return false}}];
      }};
      const test=base.extend(fixtures);
      base('first',()=>{fixtures.x=2});
      test('second',({x})=>expect(x).toBe(1));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed','passed']);
});

test('filtered tests do not register overrides in the worker', t => {
  const p = project(t, {
    'case.spec.js': `import {test,expect} from '@playwright/test';
      let n=0;
      test.use({get x(){return ++n}});
      test('excluded',()=>{});
      test('selected',({x})=>expect(x).toBe(1));`,
  });
  const r = p.run('--grep','selected','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed']);
});

test('factory signatures are captured before reading later registration settings', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      const a=async({},use)=>use(1);
      const test=base.extend({a,b:[0,{get box(){a.toString=()=>'async(args,use)=>{}';return false}}]});
      test('ok',({a})=>expect(a).toBe(1));`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed'],JSON.stringify(r.errors));
});

test('parallel tests sharing suite hooks snapshot their fixtures before beforeAll', t => {
  const p = project(t, {
    'case.spec.js': `import {test,expect} from '@playwright/test';
      test.describe.configure({mode:'parallel'});
      const settings={x:1};
      test.use(settings);
      test.beforeAll(()=>{settings.x=2});
      for(const name of ['first','second'])test(name,({x})=>expect(x).toBe(1));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed','passed']);
});

test('hook batching preserves the first selected worker profile when sharding', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base} from '@playwright/test';
      const [a,b,c]=['A','B','C'].map(x=>base.extend({x:[x,{scope:'worker'}]}));
      a.describe.parallel('hooked',()=>{a.beforeAll(()=>{});a('A1',()=>{})});
      base.describe.parallel('other',()=>{b('B1',()=>{});c('C1',()=>{});b('B2',()=>{})});`,
  });
  const r = p.run('--shard=3/4','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.title),['B2']);
});

test('parallel hook groups divide by shard count before worker count', t => {
  const p = project(t, {
    'case.spec.js': `import {test} from '@playwright/test';
      test.describe.configure({mode:'parallel'});
      test.beforeAll(()=>{});
      for(let i=0;i<4;i++)test('case'+i,()=>{});`,
  });
  const r = p.run('--workers=1','--shard=2/2','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.title),['case2','case3']);
});

test('reporting keeps declaration order across hook batches', t => {
  const p = project(t, {
    'case.spec.js': `import {test} from '@playwright/test';
      test.describe.parallel('A',()=>{test.beforeAll(()=>{});test('first',()=>{})});
      test('second',()=>{});`,
  });
  const r = spawnSync(process.execPath, [resolve('src/runner.ts'),'--list'], {cwd:p.cwd,encoding:'utf8',timeout:20000});
  assert.equal(r.status,0,r.stderr+r.stdout);
  assert.match(r.stdout,/first[\s\S]*second/);
});

test('invalid shard totals fail before parallel hook batching', t => {
  const p = project(t, {
    'case.spec.js': `import {test} from '@playwright/test';
      test.describe.parallel('A',()=>{test.beforeAll(()=>{});test('first',()=>{})});`,
  });
  const r = spawnSync(process.execPath, [resolve('src/runner.ts'),'--list','--shard=1/Infinity'],
    {cwd:p.cwd,encoding:'utf8',timeout:5000,killSignal:'SIGKILL'});
  assert.equal(r.status,1);
  assert.match(r.stderr+r.stdout,/Invalid integer Infinity/);
});

test('hook signatures are captured before the test signature', t => {
  const p = project(t, {
    'case.spec.js': `import {test} from '@playwright/test';
      const hook=()=>{}, body=()=>{};
      test.beforeEach(hook);
      body.toString=()=>{hook.toString=()=>'(args)=>{}';return '()=>{}'};
      test('valid',body);`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed']);
});

test('fixture tuple detection reads the settings slot once per pass', t => {
  const p = project(t, {
    'case.spec.js': `import {test as base,expect} from '@playwright/test';
      let reads=0;
      const a=[0,{}];
      Object.defineProperty(a,1,{get(){++reads;return {}}});
      const test=base.extend({a});
      test('count',({a})=>expect([a,reads]).toEqual([0,9]));`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed']);
});

test('a shared factory has only one parameter diagnostic across registrations', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
      const bad=async(args,use)=>{};
      const test=base.extend({one:bad,two:bad});
      test('invalid',()=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.deepEqual(r.errors.map(e=>e.message),['First argument must use the object destructuring pattern: args']);
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('fixture parameter errors stop discovery before any test and report each declaration', t => {
  const p = project(t, {
    'a.test.ts': `import {test as base} from '@playwright/test';
      const test = base.extend({unused: async ({...rest}, use) => use(1)});
      test('valid', () => { throw Error('body executed'); });
      test('unknown', async ({first, second}) => {});
      test('identifier', function (abc) {});`,
  });
  for (const flags of [[], ['--list'], ['--grep=valid']]) {
    const report = p.run('--reporter=json', ...flags);
    assert.equal(report.code, 1);
    assert.deepEqual(report.results, []);
    assert.deepEqual(report.errors.map(e => [e.location.line, e.message]), [
      [2, 'Rest property "...rest" is not supported. List all used fixtures explicitly, separated by comma.'],
      [4, 'Test has unknown parameter "first".'],
      [4, 'Test has unknown parameter "second".'],
      [5, 'First argument must use the object destructuring pattern: abc'],
    ]);
    assert.match(report.errors[1].snippet, /async \(\{first, second\}\)/);
    assert.match(report.errors[3].snippet, /function \(abc\)/);
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('a CommonJS TypeScript config can export a default after an erased import', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `import {PlaywrightTestConfig} from '@playwright/test';
      const config: PlaywrightTestConfig = { testDir: 'cases' };
      exports.default = config;`,
    'cases/a.spec.ts': `import {test} from '@playwright/test';test('selected', () => {});`,
    'outside.spec.ts': `throw Error('wrong testDir')`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code, 0, JSON.stringify(r.errors));
  assert.deepEqual(r.results.map(result => result.title), ['selected']);
});

test('test.use tuple overrides run the factory after project defaults', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{fruit:'banana', color:'blue'}}`,
    'a.spec.ts': `import {test as base,expect} from '@playwright/test';
      const test = base.extend({fruit:['apple',{option:true}]});
      test.use({fruit:[async ({fruit},use)=>use(fruit+' pear'),{scope:'test'}],color:['red',{option:true}]});
      test('override', ({fruit,color}) => expect([fruit,color]).toEqual(['banana pear','red']));`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(r.results[0].status, 'passed');
});

// @provenance verification: examples
// @provenance rule: rule_mw_error_locations
test('test.use rejects a conflicting fixture scope at the override site', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base} from '@playwright/test';
const test = base.extend({fruit:['apple',{scope:'worker'}]});
test.use({fruit:['pear',{scope:'test'}]});
test('conflict', ({fruit})=>{});`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code, 1);
  assert.match(JSON.stringify(r), /scope: 'worker'.*defined in a.spec.ts:2:/);
  assert.match(JSON.stringify(r), /a.spec.ts:3:/);
});

test('an override tuple with undefined scope defaults to test scope', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base,expect} from '@playwright/test';
      let count = 0;
      const test = base.extend({fruit:['apple',{scope:'worker'}]});
      test.use({fruit:[async ({},use)=>use(++count),{scope:undefined}]});
      for (const title of ['one','two']) test(title, ({fruit}) => expect(fruit).toBe(1));`,
  });
  const r = p.run('--reporter=json', '--workers=1');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.equal(r.errors.length,2);
  assert.match(r.errors[0].message,/Fixture "fruit" has already been registered as a \{ scope: 'worker' \}/);
});

test('a plain override preserves a worker option across tests', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base,expect} from '@playwright/test';
      let count = 0;
      const test = base.extend({fruit:['apple',{scope:'worker'}]});
      test.use({fruit:async ({},use)=>use(++count)});
      for (const title of ['one','two']) test(title, ({fruit}) => expect(fruit).toBe(1));`,
  });
  const r = p.run('--reporter=json','--workers=1');
  assert.deepEqual(r.results.map(result => result.status), ['passed', 'passed']);
});

test('test.use registers new factories with their automatic scopes and teardown order', t => {
  const p = project(t, {
    'new.spec.ts': `import {test,expect} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      const log = value => appendFileSync('events',value);
      test.use({
        autoWorker: [async ({}, use, info) => {
          log('W'); await use(); log('w'+info.workerIndex);
        }, {scope:'worker',auto:true}],
        autoTest: [async ({}, use) => {log('A'); await use(); log('a')}, {auto:true}],
        extra: async ({}, use) => {log('F'); await use(42); log('f')},
      });
      test.skip(({})=>false);
      test('uses factory', ({extra})=>expect(extra).toBe(42));
      test('only automatic', ({})=>log('B'));`,
  });
  const r = p.run('--reporter=json', '--workers=1');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(p.read('events'), 'WAFfaABaw0');
});
test('server wait exports captures to setup and tests', (t) => {
  const p = project(t, {
    'playwright.config.ts': `module.exports={globalSetup:'./setup.ts', webServer:{command:'node server.cjs',timeout:2000,wait:{stdout:/ready (?<service_id>\\d+)/}}}`,
    'server.cjs': `console.log('ready 123');setInterval(()=>{},1000)`,
    'setup.ts': `import assert from 'node:assert'; module.exports=()=>assert.equal(process.env.SERVICE_ID,'123')`,
    'a.spec.ts': `import {test,expect} from '@playwright/test';test('ready',()=>expect(process.env.SERVICE_ID).toBe('123'))`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code, 0, JSON.stringify(result.errors));
});
// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('retains closed context evidence after a later failure', (t) => {
  const p = project(t, {
    'a.spec.ts': `import {test} from '@playwright/test';test.use({screenshot:'only-on-failure',trace:'retain-on-failure'});
test('closed',async({browser})=>{const page=await browser.newPage();await page.setContent('<button>save</button>');await page.close();throw Error('late')})`,
  });
  assert.equal(p.run('--reporter=json').code, 1);
  assert.match(p.read('test-results/a-closed/error-context.md'), /late/);
  assert.ok(p.read('test-results/a-closed/test-failed-1.png').includes('PNG'));
  assert.ok(p.read('test-results/a-closed/trace.zip').startsWith('PK'));
});
// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('a manual stop cannot take the runner trace', (t) => {
  const p = project(t, {
    'a.spec.ts': `import {test,expect} from '@playwright/test';
test.use({trace:'on'});
test('managed',async({context})=>{await expect(context.tracing.stop()).rejects.toThrow(/test runner/)})`,
  });
  const result = p.run('--reporter=json');
  assert.equal(result.code, 0, JSON.stringify(result.results));
  assert.ok(p.read('test-results/a-managed/trace.zip').startsWith('PK'));
});
test('step reporters receive typescript source locations and skip reasons', (t) => {
  const p = project(t, {
    'playwright.config.ts': `export default {reporter:[['./reporter.ts'],['json']]}`,
    'reporter.ts': `import { Reporter, TestStep } from '@playwright/test/reporter';
import { writeFileSync } from 'node:fs';
export default class Custom implements Reporter {
  onStepEnd(t,r,s:TestStep){if(s.title==='optional')writeFileSync('step',JSON.stringify([s.location.line,s.annotations[0].description]))}
}`,
    'a.spec.ts': `import {test} from '@playwright/test';
test('step',async()=>{
  await test.step('optional',async s=>s.skip(true,'not configured'))
})`,
  });
  assert.equal(p.run().code, 0);
  assert.deepEqual(JSON.parse(p.read('step')), [3, 'not configured']);
});
test('benchmark reporter pairs start, hooks and end across slot reuse', (t) => {
  const prev = process.env.MW_RESULT;
  const dir = mkdtempSync(resolve('reporter-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) {
      delete process.env.MW_RESULT;
    } else {
      process.env.MW_RESULT = prev;
    }
  });
  process.env.MW_RESULT = resolve(dir, 'result.json');
  const reporter = new Reporter();
  for (const repeatEachIndex of [0, 1]) {
    const identity = { id: 'test', repeatEachIndex };
    const result = { parallelIndex: 0, retry: 0, status: 'passed', duration: 3, startTime: new Date() };
    reporter.onTestBegin(identity, result);
    reporter.onStepEnd(identity, result, {
      category: 'hook',
      title: 'Before Hooks',
      startTime: result.startTime,
      duration: 1,
    });
    reporter.onStepBegin(identity, result, {
      category: 'hook',
      title: 'After Hooks',
      startTime: result.startTime,
    });
    reporter.onTestEnd(identity, result);
  }
  const ids = readFileSync(process.env.MW_RESULT + '.events', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).attemptKey);
  assert.ok(ids[0]);
  assert.notEqual(ids[0], ids[4]);
  assert.deepEqual(ids, [...Array(4).fill(ids[0]), ...Array(4).fill(ids[4])]);
});
test('supervisor survives a stats outage and kills a stuck proxy', { timeout: 6000 }, async (t) => {
  const prev = process.env.MW_RESULT;
  const child = spawn(process.execPath, [
    '-e',
    `process.on('SIGINT',()=>{});setInterval(()=>{},1000);console.log('ready')`,
  ]);
  t.after(() => {
    child.kill('SIGKILL');
    if (prev === undefined) {
      delete process.env.MW_RESULT;
    } else {
      process.env.MW_RESULT = prev;
    }
  });
  process.env.MW_RESULT = 'unused';
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('offline');
  });
  await once(child.stdout, 'data');
  const supervisor = new Supervisor();
  supervisor.proxy = Promise.resolve({ child, server: 'http://localhost' });
  await supervisor.close();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(child.signalCode, 'SIGKILL');
});
test('CommonJS .js retries refresh relative dependencies on one host', (t) => {
  const p = project(t, {
    'package.json': '{}',
    'counter.js': 'let n=0;module.exports=()=>++n',
    'lazy.js': 'let n=0;module.exports=()=>++n',
    'case.spec.js': `const {test,expect}=require('@playwright/test');
    const next=require('./counter');
    const {threadId}=require('node:worker_threads');
    for(let i=0;i<4;i++)test(String(i),async({},info)=>{
      expect(next()).toBe(1);
      await info.attach(String(threadId),{body:'thread'});
      await new Promise(r=>setTimeout(r,60));
      expect(require('./lazy')()).toBe(1);
      if(!info.retry)throw Error('retry');
    })`,
  });
  const { code, results } = p.run('--workers=4', '--retries=1', '--fully-parallel', '--reporter=json');
  assert.equal(code, 0, JSON.stringify(results));
  assert.equal(results.length, 8);
  assert.equal(new Set(results.map((r) => r.attachments[0].name)).size, 1);
  assert.equal(new Set(results.map((r) => r.parallelIndex)).size, 4);
});
// @provenance verification: examples
// @provenance rule: rule_mw_virtual_exit_containment
test('async throws and exits fail only their owning slots', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';
  test('exit',()=>new Promise(()=>setTimeout(()=>process.exit(17),10)));
  test('throw',()=>new Promise(()=>setTimeout(()=>{throw Error('owned')},20)));
  test('healthy',()=>new Promise(r=>setTimeout(r,120)))`,
  });
  const { results } = p.run('--workers=3', '--fully-parallel', '--reporter=json', '--timeout=1000');
  assert.deepEqual(results.map((r) => [r.title, r.errors[0]?.message ?? r.status]).sort(), [
    ['exit', 'worker process exited unexpectedly (code=17, signal=null)'],
    ['healthy', 'passed'],
    ['throw', 'owned'],
  ]);
});
test('an unowned rejection fails the run without failing either slot', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';import {AsyncResource} from 'node:async_hooks';
      const external=new AsyncResource('external');
      test('one',async()=>{
        external.runInAsyncScope(()=>{Promise.reject(Error('unowned'))});
        await new Promise(r=>setTimeout(r,50));
      });
      test('two',()=>new Promise(r=>setTimeout(r,100)))`,
  });
  const r = p.run('--reporter=json', '--workers=2', '--fully-parallel');
  assert.deepEqual(r.results.map((x) => x.status), ['passed', 'passed']);
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 1);
});
test('strict entry points and launch server lifecycle', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect,chromium,request,webkit,firefox} from '@playwright/test';
    test('strict',async()=>{
      for(const f of [()=>request.newContext({ignoreHTTPSErrors:true}),
       ...[chromium,webkit,firefox].flatMap(b=>[()=>b.launchPersistentContext('',{ignoreHTTPSErrors:true}),
       ()=>b.launch({args:['--allow-insecure-localhost']}),()=>b.launch({args:['--ignore-certificate-errors-spki-list=x']})])]){
        await expect(async()=>await f()).rejects.toThrow(/Strict isolation/);
      }
    });
    test('ws',async()=>{
      const s=await chromium.launchServer({wsPath:'token'});
      try{
        const b=await chromium.connect(s.wsEndpoint()+'?probe=1',{slowMo:1});
        await expect(async()=>await b.newContext({ignoreHTTPSErrors:true})).rejects.toThrow(/Strict isolation/);
        await b.close();
      }finally{await Promise.all([s.close(),s.close()])}
    })`,
  });
  const r = p.run('--strict-isolation', '--reporter=json', '--timeout=4000');
  assert.equal(r.code, 0, JSON.stringify(r.results));
});
test('worker fixture groups reuse compatible files and restart incompatible workers in one slot', t => {
  const p = project(t, {
    'a.test.ts': `import {test, expect} from '@playwright/test';
      let touched = false;
      test('base', () => { touched = true; });
      const worker = test.extend({value: ['one', {scope:'worker'}]});
      const changed = worker.extend({value: 'two'});
      worker('extended', ({value}, info) => {
        expect(value).toBe('one');
        expect(touched).toBe(false);
        expect(process.env.TEST_WORKER_INDEX).toBe(String(info.workerIndex));
      });
      changed('override', ({value}) => expect(value).toBe('two'));
      worker('same', ({value}) => expect(value).toBe('one'));`,
    'b.test.ts': `import {test} from '@playwright/test';
      test.extend({unit:1})('local', ({unit}) => test.expect(unit).toBe(1));`,
  });
  const report = p.run('--workers=1', '--reporter=json');
  assert.equal(report.code, 0, JSON.stringify(report.results));
  assert.deepEqual(report.results.map(r => [r.title, r.workerIndex, r.parallelIndex]), [
    ['base', 0, 0], ['local', 0, 0], ['extended', 1, 0], ['same', 1, 0], ['override', 2, 0],
  ]);
});

test('concurrent worker profiles have independent globals, including during teardown', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {globalSetup:'./setup'}`,
    'setup.ts': `import {appendFileSync} from 'node:fs';
      export default () => {
        appendFileSync('log','[');
        process.env.SEED = 'ready';
        return () => appendFileSync('log',']');
      };`,
    'a.test.ts': `import {test, expect} from '@playwright/test';
      global.log = [];
      for (const name of ['a','b']) {
        const child = test.extend({owner:[async ({}, use) => {
          global.log.push(name);
          await use(name);
          expect(global.log).toEqual([name,name]);
        },{scope:'worker'}]});
        child(name, async ({owner}) => {
          expect(process.env.SEED).toBe('ready');
          const channel = new BroadcastChannel('profiles');
          try {
            await new Promise(resolve => {
              channel.onmessage = () => {channel.postMessage('ack'); resolve()};
              channel.postMessage('ready');
            });
          } finally { channel.close(); }
          globalThis.log.push(owner);
          expect(global.log).toEqual([owner,owner]);
        });
      }`,
  });
  const r = p.run('--workers=2', '--reporter=json', '--timeout=4000');
  assert.equal(r.code, 0, JSON.stringify([r.errors, r.results]));
  assert.equal(r.peakOverlap, 2);
  assert.equal(p.read('log'), '[]');
});

test('concurrent repeats and different profiles across files isolate their worker globals', t => {
  const spec = name => `import {test as base,expect} from '@playwright/test';
    const test = base.extend({profile:['${name}', {scope:'worker'}]});
    test('owns', async ({profile},info) => {
      global.owner = info.workerIndex;
      const port = new BroadcastChannel('cross-file');
      try {
        await new Promise(resolve => {
          port.onmessage = () => {port.postMessage('ack');resolve()};
          port.postMessage('ready');
        });
      } finally {port.close()}
      expect(global.owner).toBe(info.workerIndex);
    });`;
  const p = project(t, {'a.test.ts':spec('a'),'b.test.ts':spec('b')});
  for (const args of [[], ['a.test.ts', '--repeat-each=2']]) {
    const r = p.run(...args, '--workers=2', '--reporter=json', '--timeout=4000');
    assert.deepEqual(r.results.map(t => t.status), ['passed','passed']);
    assert.equal(r.peakOverlap, 2);
  }
});

test('a native worker crash during disposal fails the run but preserves sibling and project cleanup', t => {
  const p = project(t, {
    'package.json':'{}',
    'playwright.config.ts':`export default {projects:[
      {name:'run',testMatch:/a.test.ts$/,teardown:'clean'},
      {name:'clean',testMatch:/clean.test.ts$/}
    ]}`,
    'a.test.ts':`const {test:base}=require('@playwright/test');
      const external=new (require('node:async_hooks').AsyncResource)('external');
      const test=base.extend({worker:[async ({},use,info)=>{
        await use(1);
        if (!info.workerIndex) external.runInAsyncScope(()=>process.exit(17));
        else require('node:fs').appendFileSync('log','sibling;');
      },{scope:'worker'}]});
      test.describe.configure({mode:'parallel'});
      test('a',({worker})=>{});
      test('b',({worker})=>{});`,
    'clean.test.ts': `import {test} from '@playwright/test';import {appendFileSync} from 'node:fs';
      test('cleanup',()=>appendFileSync('log','clean;'));`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.equal(r.code, 1);
  assert.match(r.errors[0].message, /worker process exited unexpectedly \(code=17, signal=null\)/);
  assert.equal(p.read('log'), 'sibling;clean;');
});

test('typed CommonJS and ESM share one native graph per worker, including aliases and packages', t => {
  const spec = `const { test, expect, state } = require('./helper');
    const title: string = 'owner';
    test(title, async ({owner}, info) => {
      expect(owner).toBe(info.workerIndex);
      expect(state).toBe(require('alias').state);
      expect(state).toBe(require(require.resolve('./helper.ts')).state);
      expect(state).toBe((await import('./esm.mjs')).state);
      expect(state).toBe((await import('./helper.ts')).default.state);
      expect(state.starts).toBe(1);
      expect(globalThis.owner).toBe(owner);
      expect(require('plugin').owner()).toBe(owner);
      expect(require('plugin').state).toBe(state);
    });`;
  const p = project(t, {
    'package.json':'{}',
    'tsconfig.json':`{"compilerOptions":{"paths":{"alias":["./helper.ts"]}}}`,
    'node_modules/plugin/index.js':`module.exports={assign:value=>{owner=value},owner:()=>global.owner,state:global.state};`,
    'helper.ts': `const { test: base, expect } = require('@playwright/test');
      const state = global.state = {starts:0};
      const test = base.extend({
        owner: [async ({},use,info) => {
          state.starts++;
          require('plugin').assign(info.workerIndex);
          const port = new BroadcastChannel('typed-commonjs');
          try {
            await new Promise(resolve => {
              port.onmessage = () => {port.postMessage('ack');resolve()};
              port.postMessage('ready');
            });
          } finally {port.close()}
          await use(info.workerIndex);
        },{scope:'worker'}]
      });
      module.exports = {test, expect, state};`,
    'esm.mjs': `import helper from './helper.ts';export const state = helper.state;`,
    'a.test.ts': spec,
    'b.test.ts': spec,
    'c.test.ts': spec,
  });
  const r = p.run('--workers=2', '--reporter=json', '--timeout=4000');
  assert.equal(r.code, 0, JSON.stringify([r.errors,r.results]));
  assert.deepEqual(r.results.map(t => t.status), ['passed','passed','passed']);
  assert.equal(new Set(r.results.map(t => t.workerIndex)).size, 2);
});

test('matching nested worker settings are rejected even when the outer value is identical', t => {
  const p = project(t, {
    'a.test.ts': `import {test} from '@playwright/test';
      test.use({trace:'off'});
      test('a', () => {});
      test.describe('nested', () => {
        test.use({trace:'off'});
        test('b', () => {});
      });`,
  });
  const r = p.run('--workers=2', '--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.match(r.errors[0].message,/Cannot use\(\{ trace \}\) in a describe group/);
  assert.equal(r.errors[0].location.line,5);
});

test('nested use rejects inherited worker scope during collection at each test pool', t => {
  const p = project(t, {
    'a.spec.ts': `import {test as base} from '@playwright/test';
      const test=base.extend({foo:[undefined,{scope:'worker'}]});
      test.describe('suite',()=>{
        test.use({foo:'bar'});
        test('one',({foo})=>{});
        test('two',({foo})=>{});
      });`,
  });
  const r = p.run('--reporter=json','-g','one');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.equal(r.errors.length,2);
  for (const error of r.errors) {
    assert.match(error.message,/Cannot use\(\{ foo \}\) in a describe group, because it forces a new worker\.\nMake it top-level in the test file or put in the configuration file\./);
    assert.deepEqual(error.location,{file:resolve(p.cwd,'a.spec.ts'),line:4,column:14});
  }
});

test('registration conflicts precede nested worker diagnostics for each test type', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const local=base.extend({foo:['a',{scope:'test'}]});
const shared=base.extend({foo:['a',{scope:'worker'}]});
const automatic=base.extend({foo:['a',{scope:'worker',auto:true}]});
base.describe('suite',()=>{
  base.use({foo:['b',{scope:'worker'}]});
  local('one',({foo})=>{});shared('two',({foo})=>{});automatic('three',({foo})=>{});
});`,
  });
  const r = p.run('--reporter=json','--list');
  assert.equal(r.code,1);
  assert.deepEqual(r.results,[]);
  assert.deepEqual(r.errors.map(e=>e.message.split('\n')[0]),[
    `Fixture "foo" has already been registered as a { scope: 'test' } fixture defined in case.spec.ts:2:18.`,
    'Cannot use({ foo }) in a describe group, because it forces a new worker.',
    `Fixture "foo" has already been registered as a { auto: 'worker' } fixture defined in case.spec.ts:4:22.`,
  ]);
  assert.deepEqual(r.errors.map(e=>e.location.line),[6,6,6]);
});

test('a virtual worker resolves builtin fixtures on the base test shared with discovery', t => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('base',({locale})=>expect(locale).toBe('en-US'));
      test.describe('nested',()=>{
        test.use({locale:'fr-FR'});
        test('override',({locale})=>expect(locale).toBe('fr-FR'));
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[
    ['base','passed',0],['override','passed',0],
  ]);
  assert.equal(r.code,0);
});

test('worker-only nested overrides fail the selected group before its first body', t => {
  const p = project(t, {
    'case.spec.ts': `import {test as base} from '@playwright/test';
const test=base.extend({foo:['a',{scope:'worker'}]});
test('first',()=>{});
test.describe('nested',()=>{
 if(process.env.TEST_WORKER_INDEX)test.use({foo:'other'});
 test('second',()=>{});
});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code,1);
  assert.deepEqual(r.results.map(a=>[a.title,a.status,a.workerIndex]),[
    ['first','failed',-1],['second','skipped',-1],
  ]);
  assert.match(r.results[0].error.message,/case\.spec\.ts:5:40: Cannot use\(\{ foo \}\) in a describe group/);
  const filtered = p.run('--reporter=json','-g','first');
  assert.equal(filtered.code,0);
  assert.deepEqual(filtered.results.map(a=>a.title),['first']);
});

test('nested test-scoped settings keep one effective worker profile', t => {
  const p = project(t, {
    'a.spec.ts': `import {test} from '@playwright/test';
      test.use({locale:'en-US'});
      test('a',()=>{});
      test.describe('nested',()=>{
        test.use({locale:'fr-FR'});
        test('b',({locale})=>{if(locale!=='fr-FR')throw Error(locale)});
      });`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.equal(r.code,0);
  assert.deepEqual(r.results.map(t=>t.workerIndex),[0,0]);
});

test('worker fixture identity follows the factory even when separate extensions have different flags', t => {
  const p = project(t, {
    'a.test.ts': `import {test, expect} from '@playwright/test';
      let count = 0;
      const shared = async ({},use) => use(++count);
      for (const auto of [false,true]) {
        const child = test.extend({value:[shared,{scope:'worker',auto}]});
        child(String(auto), ({value}) => expect(value).toBe(1));
      }`,
  });
  const r = p.run('--workers=1', '--reporter=json');
  assert.deepEqual(r.results.map(t => [t.workerIndex,t.status]), [[0,'passed'],[0,'passed']]);
});

test('parallel siblings do not join an earlier default group with the same fixtures', t => {
  const p = project(t, {
    'a.test.ts': `import {test} from '@playwright/test';
      test('regular', () => {});
      test.describe.parallel('parallel', () => {
        test('first', () => {});
        test('second', () => {});
      });`,
  });
  const report = p.run('--workers=3', '--reporter=json');
  assert.equal(report.code, 0, JSON.stringify(report.results));
  assert.equal(new Set(report.results.map(r => r.parallelIndex)).size, 3);
});

test('each repeat starts a fresh worker even on the same parallel slot', t => {
  const p = project(t, {
    'a.test.ts': `import {test, expect} from '@playwright/test';
      let visits = 0;
      test('repeat', ({}, info) => {
        expect(visits++).toBe(0);
        expect(info.workerIndex).toBe(info.repeatEachIndex);
      });`,
  });
  const report = p.run('--workers=1', '--repeat-each=2', '--reporter=json');
  assert.equal(report.code, 0, JSON.stringify(report.results));
  assert.deepEqual(report.results.map(r => r.workerIndex), [0, 1]);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_produced_env
test('only dependent projects and owning cleanup receive worker environment changes', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {globalSetup:'./start.ts', projects:[
      {name:'left', teardown:'clean'},
      {name:'right'},
      {name:'child', dependencies:['left']},
      {name:'other', dependencies:['right']},
      {name:'grandchild', dependencies:['child']},
      {name:'clean'},
    ]}`,
    'start.ts': `export default () => {process.env.START_VALUE='original'}`,
    'case.spec.ts': `import {test as base, expect} from '@playwright/test';
      const test = base.extend({fixture:[async ({},use,info) => {
        await use(1);
        if(info.project.name==='left') process.env.OWNED='after-stop';
      },{scope:'worker'}]});
      test('inspect',({fixture},info)=>{
        const env = process.env;
        const project = info.project.name;
        if (project==='left') {
          env.OWNED='from-worker';
          delete env.START_VALUE;
        } else if (project==='right') {
          env.OTHER='right';
        } else if (project==='other') {
          expect([env.START_VALUE,env.OWNED,env.OTHER]).toEqual(['original',undefined,'right']);
        } else {
          expect([env.START_VALUE,env.OWNED,env.OTHER]).toEqual([undefined,'from-worker',undefined]);
          if (project==='child') env.CHILD='from-child';
          else expect(env.CHILD).toBe(project==='grandchild'?'from-child':undefined);
        }
      });`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.deepEqual(r.results.map(t => t.status), Array(6).fill('passed'));
  assert.doesNotMatch(JSON.stringify(r.config), /from-worker|from-child/);
});

test('shared cleanup applies setup changes in phase order before loading worker config', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {use:{baseURL:process.env.PROJECT_URL},projects:[
      {name:'last',dependencies:['first'],teardown:'clean'},
      {name:'peer',teardown:'clean'},{name:'first'},{name:'clean'}
    ]}`,
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('url',({baseURL},info)=>{
        const name=info.project.name;
        const expected={last:'first',clean:'last'}[name];
        expect([baseURL,process.env.PROJECT_URL]).toEqual([expected,expected]);
        process.env.PROJECT_URL=name;
      });`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),Array(4).fill('passed'));
});

test('shared cleanup breaks phase ties in declaration order even for hoisted dependencies', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'dependent',dependencies:['b']},{name:'a',teardown:'clean'},
      {name:'b',teardown:'clean'},{name:'clean'}
    ]}`,
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('value',({},info)=>{
        if(info.project.name==='clean') expect(process.env.PUBLISHED).toBe('b');
        process.env.PUBLISHED=info.project.name;
      });`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),Array(4).fill('passed'));
});

test('worker metadata persists within one virtual worker and resets on retry', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {retries:1,metadata:{},projects:[{name:'a',metadata:{}}]}`,
    'case.spec.js': `import {test,expect} from '@playwright/test';
      const objects = info => [info.config.metadata,info.project.metadata,info.config.projects[0].metadata];
      test('set',({},info)=>{for(const m of objects(info)) m.value='private'});
      test('reset',({},info)=>{
        expect(objects(info).map(m=>m.value)).toEqual(Array(3).fill(info.retry?undefined:'private'));
        if(!info.retry) throw Error('intentional retry');
      });`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed','failed','passed']);
  assert.match(r.results[1].error.message,/intentional retry/);
});

for (const mode of ['restored','published','unchanged']) {
  test(`dependent worker config and metadata reflect the ${mode} environment`, t => {
    const p = project(t, {
      'playwright.config.ts': `if(process.env.TEST_WORKER_INDEX==='1')process.env.AT_START='worker';
        export default {projects:[{name:'seed'},{name:'consumer',dependencies:['seed'],
          metadata:{value:process.env.TRANSFER}}]}`,
      'case.spec.js': `import {test,expect} from '@playwright/test';
        test('env',({},info)=>{
          const mode='${mode}';
          if(info.project.name==='seed'){
            const original={...process.env};
            if(mode!=='unchanged') process.env.TRANSFER='value';
            if(mode==='restored') process.env=original;
          } else {
            const expected=mode==='published'?'value':undefined;
            expect([info.project.metadata.value,process.env.TRANSFER,process.env.AT_START])
              .toEqual([expected,expected,'worker']);
          }
        });`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.deepEqual(r.results.map(t=>t.status),['passed','passed']);
    assert.deepEqual(r.config.projects.find(p=>p.name==='consumer').metadata,{});
  });
}

test('a config write on first worker startup reaches dependent workers', t => {
  const p = project(t, {
    'playwright.config.ts': `if(process.env.TEST_WORKER_INDEX==='0') process.env.FIRST_VALUE='ready';
      export default {projects:[{name:'seed'},{name:'consumer',dependencies:['seed']}]}`,
    'case.spec.ts': `import {test,expect} from '@playwright/test';
      test('config',()=>expect(process.env.FIRST_VALUE).toBe('ready'));`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.deepEqual(r.results.map(t=>t.status),['passed','passed']);
});

for (const failure of ['exit','teardown','assertion']) {
  test(`worker ${failure} failure blocks dependents and preserves only published changes`, t => {
    const p = project(t, {
      'playwright.config.ts': `export default {projects:[{name:'seed',teardown:'clean'},
        {name:'consumer',dependencies:['seed']},{name:'clean'}]}`,
      'case.spec.ts': `import {test as base,expect} from '@playwright/test';
        const test=base.extend({w:[async({},use,info)=>{
          await use(1);
          if(info.project.name==='seed'){
            process.env.PUBLISH='during-teardown';
            if('${failure}'==='teardown') throw Error('worker failed');
          }
        },{scope:'worker'}]});
        test('inspect',({w},info)=>{
          if(info.project.name==='seed'){
            process.env.PUBLISH='before-stop';
            if('${failure}'==='exit') process.exit(1);
            if('${failure}'==='assertion') throw Error('failed');
          } else {
            expect(info.project.name).toBe('clean');
            expect(process.env.PUBLISH).toBe(${{exit:'undefined',teardown:"'before-stop'",assertion:"'during-teardown'"}[failure]});
          }
        });`,
    });
    const r = p.run('--workers=1','--reporter=json');
    assert.equal(r.code, 1);
    assert.deepEqual(r.results.map(t=>t.status),[failure==='teardown'?'passed':'failed','passed']);
    if (failure==='teardown') assert.match(r.errors[0].message,/worker failed/);
  });
}

test('one failing cleanup cannot stop another project cleanup at max failures', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {maxFailures:1,projects:[
      {name:'left',teardown:'first'}, {name:'right',teardown:'second'},
      {name:'extra',teardown:'third'}, {name:'first'}, {name:'second'}, {name:'third'},
    ]}`,
    'case.test.ts': `import {test} from '@playwright/test';
      test('run',({},info)=>{if(['first','second'].includes(info.project.name)) throw Error('cleanup')});`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.equal(r.code, 1);
  assert.deepEqual(r.results.map(t => [t.project.name,t.status]), [
    ['left','passed'],['right','passed'],['extra','passed'],['first','failed'],['second','failed'],['third','passed'],
  ]);
});

test('disposal failures on reused slots are run errors and never fail the incoming test', t => {
  const p = project(t, {
    'playwright.config.ts': `export default { projects:[{name:'left'},{name:'right'}] }`,
    'case.spec.ts': `import {test as base} from '@playwright/test';
      import {AsyncResource} from 'node:async_hooks';
      const external = new AsyncResource('external');
      const test = base.extend({worker:[async ({},use,info)=>{
        await use(1);
        if(info.project.name==='left') external.runInAsyncScope(()=>process.exit(17));
      },{scope:'worker'}]});
      test('ok',({worker})=>{});`,
  });
  const r = p.run('--workers=1','--reporter=json');
  assert.equal(r.code, 1);
  assert.deepEqual(r.results.map(t => t.status), ['passed','passed']);
  assert.match(r.errors[0].message, /worker process exited unexpectedly \(code=17, signal=null\)/);
});

test('all worker fixtures finish before a dependent phase begins in a different runtime', t => {
  const p = project(t, {
    'playwright.config.ts': `export default { projects:[
      {name:'seed',testMatch:'seed.spec.ts'},
      {name:'consumer',testMatch:'use.spec.ts',dependencies:['seed'],repeatEach:2},
    ]}`,
    'seed.spec.ts': `import {test as base} from '@playwright/test';
      import {writeFileSync} from 'node:fs';
      const test = base.extend({worker:[async ({},use)=>{
        await use(1);
        writeFileSync('marker','ready');
      },{scope:'worker'}]});
      test('prepare',({worker})=>{});`,
    'use.spec.ts': `import {test,expect} from '@playwright/test';
      import {readFileSync} from 'node:fs';
      test('consume',()=>expect(readFileSync('marker','utf8')).toBe('ready'));`,
  });
  const r = p.run('--workers=2','--reporter=json');
  assert.deepEqual(r.results.map(t => t.status), ['passed','passed','passed']);
});

test('independent projects share slots while each respects its own worker limit', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {workers:4, projects:[
      {name:'left', workers:1}, {name:'right', workers:1},
    ]}`,
    'case.test.ts': `import {test,expect} from '@playwright/test';
      import {writeFileSync,readFileSync} from 'node:fs';
      test.describe.configure({mode:'parallel'});
      test('first',async ({},info)=>{
        const port = new BroadcastChannel('projects');
        try {
          await new Promise(resolve=>{
            port.onmessage=()=>{port.postMessage('ack');resolve()};
            port.postMessage('ready');
          });
        } finally {port.close()}
        writeFileSync(info.project.name,String(info.workerIndex));
      });
      test('second',({},info)=>{
        expect(readFileSync(info.project.name,'utf8')).toBe(String(info.workerIndex));
      });`,
  });
  const r = p.run('--reporter=json', '--timeout=3500');
  assert.deepEqual(r.results.map(t => t.status), ['passed','passed','passed','passed']);
  assert.equal(r.peakOverlap, 2);
});

test('a project can use two slots and must release one before starting a third group', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {workers:4, projects:[{name:'pair',workers:2}]}`,
    'case.test.ts': `import {test,expect} from '@playwright/test';
      import {writeFileSync,existsSync} from 'node:fs';
      test.describe.configure({mode:'parallel'});
      test('one',async ()=>{
        const port=new BroadcastChannel('release');
        try {
          await new Promise(resolve=>{
            port.onmessage=({data})=>{if(data==='done')resolve();else port.postMessage('ack')};
          });
        } finally {port.close()}
      });
      test('two',async ()=>{
        const port=new BroadcastChannel('release');
        try {
          await new Promise(resolve=>{port.onmessage=resolve;port.postMessage('ready')});
          writeFileSync('released','');
        } finally {port.close()}
      });
      test('three',()=>{
        const port=new BroadcastChannel('release');
        port.postMessage('done');
        port.close();
        expect(existsSync('released')).toBe(true);
      });`,
  });
  const r = p.run('--reporter=json', '--timeout=3500');
  assert.deepEqual(r.results.map(t => t.status), ['passed','passed','passed']);
  assert.equal(r.peakOverlap, 2);
});

test('project repeat counts determine the exact attempts even when the total is unchanged', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {repeatEach:2, projects:[
      {name:'single', repeatEach:1}, {name:'double'}, {name:'triple', repeatEach:3},
    ]}`,
    'a.spec.ts': `import {test} from '@playwright/test';
      test('attempt', ({}, info) => console.log([info.project.name,info.repeatEachIndex,info.project.repeatEach].join(':')));`,
  });
  function attempts(...args) {
    const r = p.run('--workers=1', '--reporter=json', ...args);
    assert.equal(r.code, 0, JSON.stringify(r.errors));
    return r.results.map(t => t.stdout[0].text.trim());
  }
  assert.deepEqual(attempts(), [
    'single:0:1', 'double:0:2', 'double:1:2', 'triple:0:3', 'triple:1:3', 'triple:2:3',
  ]);
  assert.deepEqual(attempts('--repeat-each=1'), ['single:0:1','double:0:2','triple:0:3']);
});

test('configured setup and teardown repeats survive the command line override for dependent tests', t => {
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'setup', repeatEach:2, teardown:'clean'},
      {name:'main', repeatEach:3, dependencies:['setup']},
      {name:'clean', repeatEach:2},
    ]}`,
    'a.spec.ts': `import {test} from '@playwright/test'; test('ok',()=>{});`,
  });
  const report = p.run('--workers=1', '--reporter=json', '--repeat-each=1');
  assert.equal(report.code, 0, JSON.stringify(report.errors));
  assert.deepEqual(report.results.map(t => t.project.name), ['setup','setup','main','clean','clean']);
  assert.deepEqual(report.config.projects.map(p => p.repeatEach), [2,1,2]);
});

test('only selected projects get CLI repeats and pull in their own prerequisites', t => {
  const spec = `import {test} from '@playwright/test'; test('ok',()=>{});`;
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'setup',testMatch:'**/seed.spec.ts',teardown:'clean'},
      {name:'main',testMatch:'**/main.spec.ts',dependencies:['setup']},
      {name:'clean',testMatch:'**/clean.spec.ts'},
      {name:'other',testMatch:'**/other.spec.ts'},
    ]}`,
    'seed.spec.ts': spec, 'main.spec.ts': spec, 'other.spec.ts': spec, 'clean.spec.ts': spec,
  });
  function check(files, names, repeats) {
    const r = p.run(...files, '--workers=1', '--reporter=json', '--repeat-each=2');
    assert.equal(r.code, 0, JSON.stringify(r.errors));
    assert.deepEqual(r.results.map(t => t.project.name), names);
    assert.deepEqual(r.config.projects.map(p => p.repeatEach), repeats);
  }
  check(['other.spec.ts'], ['other','other'], [1,1,1,2]);
  check(['clean.spec.ts'], ['clean','clean'], [1,1,2,1]);
  check(['seed.spec.ts','other.spec.ts'], ['setup','setup','other','other','clean'], [2,1,1,2]);
  check(['main.spec.ts'], ['setup','main','main','clean'], [1,2,1,1]);
});

test('empty project links keep their prerequisites, failure barriers and cleanup', t => {
  const spec = `import {test} from '@playwright/test';test('ok',()=>{});`;
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'base',testMatch:'base.spec.ts'},
      {name:'middle',testMatch:'none.ts',dependencies:['base'],teardown:'clean'},
      {name:'main',testMatch:'main.spec.ts',dependencies:['middle']},
      {name:'clean',testMatch:'clean.spec.ts'},
    ]}`,
    'base.spec.ts': spec, 'main.spec.ts': spec, 'clean.spec.ts': spec,
  });
  const run = () => p.run('--project=main','--workers=2','--reporter=json','--repeat-each=2');
  const r = run();
  assert.deepEqual(r.results.map(t => t.project.name), ['base','main','main','clean']);
  assert.deepEqual(r.config.projects.map(p => p.repeatEach), [1,1,2,1]);
  writeFileSync(resolve(p.cwd,'base.spec.ts'), `import {test} from '@playwright/test';test('bad',()=>{throw Error()});`);
  assert.deepEqual(run().results.map(t => [t.project.name,t.status]), [['base','failed'],['clean','passed']]);
});

test('teardown chains leave mutually blocked projects in the report without running them', t => {
  const spec = `import {test} from '@playwright/test';test('ok',()=>{});`;
  const p = project(t, {
    'playwright.config.ts': `export default {projects:[
      {name:'setup',testMatch:'setup.spec.ts',teardown:'clean'},
      {name:'clean',testMatch:'clean.spec.ts',teardown:'last'},
      {name:'last',testMatch:'last.spec.ts'},
    ]}`,
    'setup.spec.ts': spec, 'clean.spec.ts': spec, 'last.spec.ts': spec,
  });
  const r = p.run('--project=setup','--reporter=json');
  assert.deepEqual(r.results.map(t => t.project.name), ['setup']);
  assert.equal(r.stats.skipped, 2);
  const direct = p.run('--project=clean','--reporter=json');
  assert.deepEqual(direct.results.map(t => t.project.name), ['clean','last']);
});

test('invalid repeat count still produces a structured discovery failure without files', t => {
  const r = project(t, {}).run('--pass-with-no-tests','--reporter=json','--repeat-each=abc');
  assert.equal(r.code, 1);
  assert.match(r.errors[0].message,/Invalid integer abc/);
});

test('a statically skipped parallel group never loads a worker or consumes its index', t => {
  const p = project(t, {
    'a.spec.ts': `import {test} from '@playwright/test';
      import {appendFileSync} from 'node:fs';
      appendFileSync('seen', String(process.env.TEST_WORKER_INDEX)+';');
      test.describe.configure({mode:'parallel'});
      test.skip('skip', () => {});
      test('live', () => {});`,
  });
  const r = p.run('--workers=2', '--reporter=json');
  assert.equal(r.code, 0, JSON.stringify(r.results));
  assert.equal(p.read('seen'), 'undefined;0;');
  assert.deepEqual(r.results.map(t => [t.status,t.workerIndex,t.parallelIndex]), [
    ['skipped',-1,-1], ['passed',0,1],
  ]);
});

test('relative selection, NodeNext, CJS reporter, setup and worker reuse', (t) => {
  const spec = `import {test} from '../helper.js';test('live',({shared})=>{if(!shared)throw Error('missing')})`;
  const p = project(t, {
    'playwright.config.mjs': `export default {globalSetup:'./setup',reporter:[['custom'],['json']],projects:[{name:'a',testDir:'a',testMatch:'sub/*.ts',testIgnore:'sub/selected-bad.ts'},{name:'b',testDir:'b'}]}`,
    'node_modules/custom/index.js': `exports.__esModule=true;exports.default=class {onEnd(){require('node:fs').appendFileSync('log','end')}}`,
    'setup.ts': `import fs from 'node:fs';export default ()=>fs.appendFileSync('log','setup')`,
    'a/helper.ts': `import {test as base} from '@playwright/test';import fs from 'node:fs';
    export const test=base.extend({shared:[async({},use)=>{fs.appendFileSync('log','worker');await use(true)},{scope:'worker'}]})`,
    'a/sub/selected1.ts': spec,
    'a/sub/selected2.ts': spec,
    'a/sub/selected-bad.ts': 'throw Error()',
    'a/sub/no.ts': 'throw Error()',
    'b/no.spec.ts': 'throw Error()',
  });
  const r = p.run(
    'selected',
    '--no-deps',
    '--global-timeout=10000',
    '--ignore-snapshots',
    '--quiet',
    '--workers=1',
    '-x',
    '--fail-on-flaky-tests',
  );
  assert.equal(r.results.length, 2);
  assert.equal(p.read('log'), 'setupworkerend');
});
test('fixture graph, repeated overrides, metadata and negative ARIA polling', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test as base,expect} from '@playwright/test';
    const test=base.extend({x:1}).extend({x:2}).extend({x:1,
      baseURL:async({},use)=>use('http://site.test'),
      storageState:async({baseURL},use)=>use({cookies:[],origins:[{origin:baseURL,localStorage:[{name:'k',value:'seed'}]}]})
    });
    test.skip('later',{tag:'@later'},()=>{});
    test.fixme('todo',{annotation:{type:'todo'}});
    test('live',async({page,x})=>{
      expect(x).toBe(1);
      await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main><button>Go</button><button>Next</button></main>'}));
      await page.goto('/');
      expect(await page.evaluate(()=>localStorage.k)).toBe('seed');
      const body=page.locator('body');
      await expect(body).toMatchAriaSnapshot('- button /next/i',{timeout:300});
      await page.evaluate(()=>setTimeout(()=>document.body.innerHTML='',50));
      await expect(body).not.toMatchAriaSnapshot('- button "Go"',{timeout:500});
      expect(await page.locator('button').count()).toBe(0);
      expect('text').toMatchSnapshot();
    });
    test('bound',function(){}.bind(null));`,
  });
  const r = p.run('--reporter=json', '-u');
  assert.deepEqual(
    r.results.map((x) => x.status),
    ['skipped', 'skipped', 'passed', 'passed'],
    JSON.stringify(r.results),
  );
  assert.deepEqual(r.results[0].tags, ['@later']);
  assert.equal(r.results[1].annotations[0].type, 'todo');
});
test('host restart resumes without running global setup again', (t) => {
  const p = project(t, {
    'playwright.config.mjs': `export default {globalSetup:'./setup'}`,
    'setup.ts': `import fs from 'node:fs';export default ()=>fs.appendFileSync('log','setup')`,
    'case.spec.ts': `import {test} from '@playwright/test';import {AsyncResource} from 'node:async_hooks';
    const external=new AsyncResource('external');
    test('restart',({},info)=>{if(!info.retry)external.runInAsyncScope(()=>process.exit(17))});`,
  });
  const r = p.run('--reporter=json', '--retries=1');
  assert.deepEqual(
    r.results.map((x) => x.status),
    ['failed', 'passed'],
  );
  assert.equal(p.read('log'), 'setup');
  assert.equal(r.peakOverlap, 1);
});
const failAfterStart = `import {test} from '@playwright/test';import fs from 'node:fs';
  test('failure',async()=>{
    await new Promise(resolve=>{
      function started(){if(fs.existsSync('ready')){fs.unwatchFile('ready');resolve()}}
      fs.watchFile('ready',{interval:10},started);
      started();
    });
    throw Error('original');
  });`;

test('max failures interrupts active siblings, unwinds their fixtures and leaves queued work unstarted', t => {
  for (const native of [false, true]) {
    const p = project(t, {
      'package.json': JSON.stringify({type:native ? 'commonjs' : 'module'}),
      'a.spec.ts': `${native
        ? "const {test:base}=require('@playwright/test');const fs=require('node:fs');"
        : "import {test as base} from '@playwright/test';import fs from 'node:fs';"}
        const log=value=>fs.appendFileSync('events',value+';');
        const test=base.extend({item:async({},use)=>{await use(1);log('dispose')}});
        test.afterEach(({},info)=>{log(info.status);throw Error('secondary')});
        test.afterAll(()=>log('clean'));
        test('active',async({item})=>{fs.writeFileSync('ready','started');await new Promise(()=>{})});
        test('tail',()=>log('tail'));`,
      'b.spec.ts': failAfterStart,
    });
    const r = p.run('--workers=2',native ? '-x' : '--max-failures=1','--timeout=3000','--reporter=json');
    assert.equal(r.code,1);
    assert.equal(p.read('events'),'interrupted;dispose;clean;');
    assert.deepEqual(r.results.map(a=>[a.title,a.status,a.errors]).sort(),[
      ['active','interrupted',[]], ['failure','failed',[{message:'original'}]],
    ]);
    assert.equal(r.stats.unexpected,1);
    assert.equal(r.stats.skipped,2);
    assert.deepEqual(r.errors.map(e=>e.message),['Testing stopped early after 1 maximum allowed failures.']);
  }
});

test('max failures interrupts the current setup hook and lets later hooks observe the interruption', t => {
  for (const hook of ['beforeAll','beforeEach']) {
    const p = project(t, {
      'a.spec.ts': `import {test} from '@playwright/test';import fs from 'node:fs';
        const log=value=>fs.appendFileSync('events',value+';');
        test.${hook}(()=>{fs.writeFileSync('ready','yes');return new Promise(()=>{})});
        test.${hook}(({},info)=>log('second:'+info.status));
        test.afterEach(({},info)=>log('each:'+info.status));
        test.afterAll(({},info)=>log('all:'+info.status));
        test('active',()=>log('body'));`,
      'b.spec.ts': failAfterStart,
    });
    const r = p.run('--workers=2','-x','--timeout=3000','--reporter=json');
    assert.equal(r.code,1);
    assert.equal(p.read('events'),hook === 'beforeAll' ? 'second:interrupted;all:interrupted;'
      : 'second:interrupted;each:interrupted;all:interrupted;');
    assert.equal(r.stats.unexpected,1);
    assert.equal(r.stats.skipped,1);
  }
});

test('max failures preserves cleanup when interrupted in an automatic fixture', t => {
  for (const [scope, suite] of [['test',false],['worker',false],['worker',true]]) {
    const p = project(t, {
      'a.spec.ts': `import {test as base} from '@playwright/test';import fs from 'node:fs';
        const test=base.extend({item:[async({},use)=>{
          fs.writeFileSync('ready','yes');
          await new Promise(()=>{});
          await use(1);
        },{auto:true,scope:'${scope}'}]});
        if (${suite}) test.beforeAll(()=>fs.appendFileSync('log','before;'));
        test.afterEach(({},info)=>fs.appendFileSync('log','each:'+info.status+';'));
        test.afterAll(()=>fs.appendFileSync('log','all;'));
        test('active',()=>fs.appendFileSync('log','body;'));`,
      'b.spec.ts': failAfterStart,
    });
    const r = p.run('--workers=2','-x','--timeout=3000','--reporter=json');
    assert.equal(r.code,1);
    assert.equal(p.read('log'),suite ? 'all;' : 'each:interrupted;all;');
  }
});

test('early abort closes still-open suites', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test} from '@playwright/test';import fs from 'node:fs';
    test.describe.serial('open',()=>{
      test.afterAll(()=>fs.appendFileSync('log','after'));
      test('first',()=>new Promise(r=>setTimeout(r,150)));
      test('second',()=>fs.appendFileSync('log','unexpected'));
    });
    test('failure',()=>{throw Error('abort')})`,
  });
  const r = p.run('--reporter=json', '--workers=2', '--fully-parallel', '-x');
  assert.equal(r.results.length, 2);
  assert.equal(p.read('log'), 'after');
});
// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
test('disconnected overridden browser invalidates worker dependencies', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test as base,expect} from '@playwright/test';
    const test=base.extend({
      browser:[async({browser},use)=>use(browser),{scope:'worker'}],
      root:[async({browser},use)=>use(browser),{scope:'worker'}]
    });
    test('first',async({root})=>root.close());
    test('second',({root})=>expect(root.isConnected()).toBe(true))`,
  });
  const r = p.run('--reporter=json');
  assert.equal(r.code, 0, JSON.stringify(r.results));
});
test('negative screenshots wait for change and missing baseline fails under update-snapshots=none', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';import {PNG} from 'pngjs';import fs from 'node:fs';
    test('shots',async({},info)=>{
      const image=new PNG({width:2,height:2});image.data.fill(255);
      fs.writeFileSync(info.snapshotPath('white.png'),PNG.sync.write(image));
      let calls=0;
      const target={screenshot:async()=>{if(++calls>2)image.data[0]=0;return PNG.sync.write(image)}};
      await expect(target).not.toHaveScreenshot('white.png',{timeout:1500,threshold:0});
      expect(calls).toBeGreaterThan(2);
      await expect(expect(target).toHaveScreenshot('absent.png')).rejects.toThrow(/A snapshot doesn't exist/);
    })`,
  });
  const r = p.run('--reporter=json', '--timeout=2500', '--update-snapshots=none');
  assert.equal(r.code, 0, JSON.stringify(r.results));
});
test('popup and request callbacks keep owner and listener identity', (t) => {
  const p = project(t, {
    'case.spec.ts': `import {test,expect} from '@playwright/test';
    test('events',async({page,context,browser},info)=>{
      const seen=[];
      const listener=()=>seen.push(test.info().title);
      page.on('console',listener);page.on('load',listener);page.off('console',listener);
      await page.evaluate(()=>console.log('ignored'));
      expect(seen).toEqual([]);
      const popup=page.waitForEvent('popup',p=>test.info()===info&&p.context()===context);
      await page.evaluate(()=>window.open('about:blank'));
      const child=await popup;
      expect(context.pages().includes(child)).toBe(true);
      expect(browser.contexts().includes(context)).toBe(true);
      await child.exposeFunction('current',()=>test.info().title);
      expect(await child.evaluate(()=>window.current())).toBe(info.title);
      await child.route('**/*',r=>r.fulfill({body:'ok'}));
      const request=child.waitForRequest(()=>test.info()===info);
      const response=child.waitForResponse(()=>test.info()===info);
      await child.goto('http://example.test/');
      await Promise.all([request,response]);
    })`,
  });
  const r = p.run('--reporter=json', '--timeout=3000');
  assert.equal(r.code, 0, JSON.stringify(r.results));
});
