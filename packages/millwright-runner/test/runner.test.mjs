import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

function run(t, source, args = [], env = {}, extension = 'ts') {
  mkdirSync('evidence', { recursive: true });
  const dir = mkdtempSync(resolve('evidence/run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, 'case.spec.' + extension);
  writeFileSync(path, source);
  const result = spawnSync(process.execPath, ['src/runner.ts', '--reporter=json', ...args, path], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 20000,
  });
  assert.ok(result.stdout, result.stderr || String(result.error));
  return { ...JSON.parse(result.stdout), code: result.status };
}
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
    ['--grep=^selected$'],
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
