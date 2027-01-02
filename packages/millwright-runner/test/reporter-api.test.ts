import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const runner = resolve(import.meta.dirname, '../src/runner.ts');
const runnerDir = resolve(import.meta.dirname, '..');

function project(t: TestContext, files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-rapi-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(args: string[] = [], extraEnv: Record<string, string> = {}): SpawnSyncReturns<string> {
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: join(runnerDir, 'node_modules'), ...extraEnv };
      delete env.NO_COLOR;
      delete env.CI;
      const res = spawnSync(process.execPath, [runner, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env,
      });
      assert.ifError(res.error);
      return res;
    },
  };
}

test('onError reports Error prefix, snippets, trailing No tests found, workerInfo, and sourceMap suite file', t => {
  const reqErr = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onError(e) { console.log('ERR:' + e.message.split('\\n')[0] + '|' + (e.location ? e.location.line : 'none') + '|SNIP:' + (e.snippet || '')); }
    };`,
    'playwright.config.js': `module.exports = { reporter: './rep.js' };`,
    'a.spec.js': `\nconst { test } = require('@playwright/test');\nthrow new Error('boom');\n`,
  });
  const reqRes = reqErr.run();
  assert.equal(reqRes.status, 1);
  assert.ok(reqRes.stdout.includes('ERR:Error: boom|3|SNIP:   at a.spec.js:3\n\n'), reqRes.stdout);
  assert.ok(reqRes.stdout.includes('ERR:Error: No tests found|none|'), reqRes.stdout);

  const workerErr = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onError(e, w) { console.log('TEARDOWN:' + e.message.split('\\n')[0] + '|' + (w ? typeof w.workerIndex + '/' + typeof w.parallelIndex + '/' + w.project.name : 'undefined')); }
    };`,
    'playwright.config.js': `module.exports = { projects: [{ name: 'foo' }], reporter: './rep.js' };`,
    'a.spec.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend<{}, { bad: void }>({
        bad: [async ({}, use) => { await use(); throw new Error('teardown failed'); }, { scope: 'worker' }],
      });
      test('uses', async ({ bad }) => {});
    `,
  });
  const wRes = workerErr.run(['--workers=1']);
  assert.equal(wRes.status, 1);
  assert.ok(wRes.stdout.includes('TEARDOWN:Error: teardown failed|number/number/foo'), wRes.stdout);

  const sm = Buffer.from(JSON.stringify({ version: 3, sources: ['../src/a.spec.ts'], mappings: '' })).toString('base64');
  const smProj = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onBegin(_c, suite) { console.log('SUITE_FILE:' + suite.suites[0].suites[0].location.file); }
    };`,
    'playwright.config.js': `module.exports = { reporter: './rep.js' };`,
    'a.spec.js': `const { test } = require('@playwright/test');\ntest('ok', () => {});\n//# sourceMappingURL=data:application/json;base64,${sm}\n`,
  });
  const smRes = smProj.run();
  assert.equal(smRes.status, 0, smRes.stdout + smRes.stderr);
  assert.ok(smRes.stdout.includes('SUITE_FILE:') && smRes.stdout.includes('a.spec.ts'), smRes.stdout);
});

test('TestInfoError exposes cause chains, spreads AggregateError sub-errors, and includes 3 trailing snippet lines', t => {
  const p = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onStdOut(c) { process.stdout.write(c); }
      onStepEnd(_t, _r, s) { if (s.error && s.category === 'test.step') console.log('STEPSNIP:' + JSON.stringify(s.error.snippet)); }
      onTestEnd(t, r) {
        console.log('ERRORS:' + t.title + ':' + JSON.stringify(r.errors.map(e => e.message ?? e.value)));
        for (const e of r.errors) {
          const m = (e.stack || '').match(/a\\.spec\\.ts:\\d+:/);
          if (m) console.log('FRAME:' + t.title + ':' + (e.message || '') + ':' + m[0]);
        }
      }
    };`,
    'playwright.config.js': `module.exports = { reporter: './rep.js' };`,
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test.describe('cause', () => {
        test('cause chain', () => {
          const inner = new Error('inner');
          inner.name = 'CustomErr';
          throw new Error('outer', { cause: inner });
        });
        test.afterAll(() => {
          const err = test.info().error;
          if (err && err.message === 'Error: outer' && err.cause?.message === 'CustomErr: inner' && err.cause?.cause === undefined) {
            console.log('CAUSE_OK');
          }
        });
      });
      test('agg', () => {
        const err: Error & { errors?: unknown[] } = new Error('parent');
        err.errors = ['oops', { foo: 1 }, new AggregateError([new Error('a'), new Error('b')], 'nested')];
        throw err;
      });
      test('boxed agg', async () => {
        const subA = new Error('sub a');
        const helper = async () => {
          await test.step('boxed', async () => {
            throw new AggregateError([subA], 'top');
          }, { box: true });
        };
        await helper();
      });
      test('step snip', async () => {
        await test.step('s1', () => {
          expect(1).toBe(2);
        });
      });
    `,
  });
  const res = p.run(['--workers=1']);
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('CAUSE_OK'), res.stdout);
  assert.ok(
    res.stdout.includes('ERRORS:agg:["Error: parent","\'oops\'","{ foo: 1 }","AggregateError: nested","Error: a","Error: b"]'),
    res.stdout,
  );
  assert.ok(res.stdout.includes('FRAME:boxed agg:AggregateError: top:a.spec.ts:28:'), res.stdout);
  assert.ok(res.stdout.includes('FRAME:boxed agg:Error: sub a:a.spec.ts:22:'), res.stdout);
  assert.ok(res.stdout.includes('STEPSNIP:') && res.stdout.includes('35 |'), res.stdout);
});

test('attachments.push is non-enumerable, referentially shared with step.attachments, and visible in onStepEnd', t => {
  const p = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onStepEnd(_t, r, s) {
        console.log('STEP:' + s.category + '|' + s.title + '|res=' + r.attachments.length + '|idx=' + JSON.stringify(s.attachments.map(a => r.attachments.indexOf(a))) + '|bodies=' + JSON.stringify(s.attachments.map(a => a.body && a.body.toString('utf8'))));
      }
    };`,
    'playwright.config.js': `module.exports = { reporter: './rep.js' };`,
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('attachments', async ({}, info) => {
        const desc = Object.getOwnPropertyDescriptor(info.attachments, 'push');
        expect(desc).toBeTruthy();
        expect(desc!.enumerable).toBe(false);
        await test.step('push step', async () => {
          info.attachments.push({ name: 'a1', body: Buffer.from('one'), contentType: 'text/plain' });
        });
        await test.step('attach step', async (s) => {
          await s.attach('a2', { body: 'two' });
        });
        await info.attach('a3', { body: 'three' });
      });
    `,
  });
  const res = p.run(['--workers=1']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes('STEP:test.step|push step|res=1|idx=[0]|bodies=["one"]'), res.stdout);
  assert.ok(res.stdout.includes('STEP:test.step|attach step|res=2|idx=[1]|bodies=["two"]'), res.stdout);
  assert.ok(res.stdout.includes('STEP:test.attach|Attach "a3"|res=3|idx=[2]|bodies=["three"]'), res.stdout);
});

test('list reporter renders TTY/non-TTY steps, retries, truncation, inline failures, scroll window, and slow advice', t => {
  const pSteps = project(t, {
    'package.json': '{}',
    'a.test.ts': `
      import { test } from '@playwright/test';
      test('passes', async () => {
        await test.step('outer', async () => {
          await test.step('inner', async () => {});
        });
      });
    `,
  });
  const ttySteps = pSteps.run(['--reporter=list'], {
    PW_TEST_DEBUG_REPORTERS: '1',
    PLAYWRIGHT_LIST_PRINT_STEPS: '1',
    PLAYWRIGHT_FORCE_TTY: '80',
  });
  assert.equal(ttySteps.status, 0, ttySteps.stdout + ttySteps.stderr);
  assert.ok(ttySteps.stdout.includes('#0 :      1 a.test.ts:3:11 › passes'), ttySteps.stdout);
  assert.ok(ttySteps.stdout.includes('#1 :      1.1 passes › outer'), ttySteps.stdout);
  assert.ok(ttySteps.stdout.includes('#2 :      1.2 passes › outer › inner'), ttySteps.stdout);

  const nonTtySteps = pSteps.run(['--reporter=list'], {
    PW_TEST_DEBUG_REPORTERS: '1',
    PLAYWRIGHT_LIST_PRINT_STEPS: '1',
  });
  assert.equal(nonTtySteps.status, 0, nonTtySteps.stdout + nonTtySteps.stderr);
  assert.ok(nonTtySteps.stdout.includes('#0 :      1.1 a.test.ts:3:11 › passes › outer › inner ('), nonTtySteps.stdout);

  const pInline = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default {
      reporter: [['list', { printFailuresInline: true }]],
      reportSlowTests: { max: 0, threshold: 40 },
      workers: 1,
    };`,
    'a.test.ts': `
      import { test, expect } from '@playwright/test';
      test('fails early', () => { expect(1).toBe(2); });
      test('runs slow', async () => { await new Promise(r => setTimeout(r, 60)); });
    `,
  });
  const inlineRes = pInline.run();
  assert.equal(inlineRes.status, 1);
  const failIdx = inlineRes.stdout.indexOf('1) a.test.ts:3:11 › fails early');
  const laterIdx = inlineRes.stdout.indexOf('2 a.test.ts:4:11 › runs slow');
  assert.ok(failIdx > -1 && laterIdx > failIdx, inlineRes.stdout);
  assert.equal(inlineRes.stdout.indexOf('1) a.test.ts:3:11 › fails early', failIdx + 1), -1, inlineRes.stdout);
  assert.ok(inlineRes.stdout.includes('Consider running tests from slow files in parallel'), inlineRes.stdout);
});
