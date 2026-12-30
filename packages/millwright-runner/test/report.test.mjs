import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function project(t) {
  const cwd = mkdtempSync(resolve('report-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    write: (file, text) => writeFileSync(resolve(cwd, file), text),
    read: (file) => readFileSync(resolve(cwd, file), 'utf8'),
    run: (args, env = {}) =>
      spawnSync(process.execPath, [resolve('src/runner.ts'), ...args], {
        cwd,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 15000,
      }),
  };
}

test('text summary and supplementary JSON agree on retries, skips and failures', (t) => {
  const p = project(t);
  p.write(
    'a.spec.js',
    `import { test } from '@playwright/test';
test.describe('nested', () => {
  test('retry', ({}, info) => { if (!info.retry) throw Error('first'); });
  test.skip('skip', () => {});
  test('fail', () => { throw Error('last'); });
  test('pass', () => console.log('hello'));
});`,
  );
  const r = p.run(['--retries=1'], { PW_TEST_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: 'result.json' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Running 4 tests using 1 worker/);
  assert.match(r.stdout, /1\) a.spec.js:5:/);
  assert.match(r.stdout, /1 failed[\s\S]+1 flaky[\s\S]+1 skipped[\s\S]+1 passed/);
  const json = JSON.parse(p.read('result.json'));
  assert.equal(json.stats.flaky, 1);
  assert.equal(json.suites[0].suites[0].specs[0].tests[0].results.length, 2);
});

test('reporters receive ordered steps and both streams without contaminating stdout', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import { test } from '@playwright/test';
test('streams', async () => test.step('log', async () => { console.log('out'); console.error('err'); }));`,
  );
  p.write(
    'custom.cjs',
    `const log = x => require('node:fs').appendFileSync('events', x);
module.exports = class {
  onStepBegin(t,r,s) { log('+' + s.title); }
  onStepEnd(t,r,s) { log('-' + s.title); }
  onStdOut(chunk) { log(chunk); }
  onStdErr(chunk) { log(chunk); }
  onEnd() { log('end'); }
}`,
  );
  p.write(
    'playwright.config.cjs',
    `module.exports = { reporter: [['./custom.cjs'], ['json'], ['junit', {outputFile:'j.xml'}]] };`,
  );
  const r = p.run([]);
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results[0];
  assert.deepEqual(result.stderr, [{ text: 'err\n' }]);
  assert.match(p.read('events'), /\+logout\nerr\n-log.*end/);
  assert.match(p.read('j.xml'), /<system-out>.*out/);
});

test('test list narrows projects and resolves a TSX helper from a JS specifier', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={projects:[{name:'one'},{name:'two'}]}`);
  p.write('helper.tsx', `export function value(): number { return 3; }`);
  p.write(
    'a.spec.ts',
    `import {test,expect} from '@playwright/test';
import {value} from './helper.js';
test.describe('group',()=>test('selected',()=>expect(value()).toBe(3)));
test('other',()=>{throw Error('unexpected')});`,
  );
  p.write('include.txt', '[two] › a.spec.ts:3:27 › group\n');
  const run = p.run(['--test-list=include.txt', '--reporter=json']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    JSON.parse(run.stdout).results.map((r) => [r.title, r.project.name]),
    [['selected', 'two']],
  );
});
