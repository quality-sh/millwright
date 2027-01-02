import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const runner = resolve(import.meta.dirname, '../src/runner.ts');
const runnerDir = resolve(import.meta.dirname, '..');

function makeEnv(extraEnv: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: join(runnerDir, 'node_modules') };
  delete env.NO_COLOR;
  delete env.CI;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function project(t: TestContext, files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-step-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(args: string[] = [], extraEnv: Record<string, string | undefined> = {}): SpawnSyncReturns<string> {
      const res = spawnSync(process.execPath, [runner, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: makeEnv(extraEnv),
      });
      assert.ifError(res.error);
      return res;
    },
    start(args: string[] = [], extraEnv: Record<string, string | undefined> = {}) {
      const child = spawn(process.execPath, [runner, ...args], {
        cwd,
        env: makeEnv(extraEnv),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      });
      return child;
    },
  };
}

function waitForOutput(
  child: ReturnType<typeof spawn>,
  marker: string,
): { output: () => string; ready: Promise<void>; exited: Promise<number | null> } {
  let buf = '';
  const ready = Promise.withResolvers<void>();
  const onChunk = (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    if (buf.includes(marker)) ready.resolve();
  };
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  const exited = new Promise<number | null>((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('exit', code => {
      ready.resolve();
      resolveExit(code);
    });
  });
  return { output: () => buf, ready: ready.promise, exited };
}

test('test wrapper reloads helper per worker, unhandled exception in test.fail restarts worker, and inconsistent worker suites fail cleanly', t => {
  const wrap = project(t, {
    'package.json': '{}',
    'helper.js': `
      const { test } = require('@playwright/test');
      console.log('MARK:helper');
      exports.wrap = (title, fn) => test(title, fn);
    `,
    'a.spec.ts': `
      import { test } from '@playwright/test';
      console.log('MARK:a');
      const { wrap } = require('./helper');
      wrap('t1', () => console.log('MARK:t1'));
    `,
  });
  const wRes = wrap.run(['--workers=1', '--reporter=line']);
  assert.equal(wRes.status, 0, wRes.stdout + wRes.stderr);
  const marks = wRes.stdout.split('\n').filter(l => l.startsWith('MARK:'));
  assert.deepEqual(marks, ['MARK:a', 'MARK:helper', 'MARK:a', 'MARK:helper', 'MARK:t1']);

  const restart = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend<{}, { w: void }>({
        w: [async ({}, use, info) => {
          await use();
          console.log('SEQ:teardown=' + info.workerIndex);
        }, { scope: 'worker', auto: true }],
      });
      test('bad', async () => {
        test.fail();
        console.log('SEQ:bad=' + test.info().workerIndex);
        setTimeout(() => { throw new Error('boom'); }, 0);
        await new Promise(r => setTimeout(r, 200));
      });
      test('good', () => {
        console.log('SEQ:good=' + test.info().workerIndex);
      });
    `,
  });
  const rRes = restart.run(['--workers=1', '--reporter=list']);
  assert.equal(rRes.status, 0, rRes.stdout + rRes.stderr);
  const seq = rRes.stdout.split('\n').filter(l => l.startsWith('SEQ:'));
  assert.deepEqual(seq, ['SEQ:bad=0', 'SEQ:teardown=0', 'SEQ:good=1', 'SEQ:teardown=1']);

  const mismatch = project(t, {
    'package.json': '{}',
    'a.spec.js': `
      import { test } from '@playwright/test';
      const names = process.env.TEST_WORKER_INDEX !== undefined ? ['foo'] : ['foo', 'bar', 'baz'];
      for (const n of names) test('T ' + n, () => {});
    `,
  });
  const mRes = mismatch.run(['--workers=1', '--reporter=list'], { TEST_WORKER_INDEX: undefined });
  assert.equal(mRes.status, 1);
  assert.match(mRes.stdout, /1 passed/);
  assert.match(mRes.stdout, /2 failed/);
  assert.equal(
    mRes.stdout.split('Test not found in the worker process. Make sure test title does not change.').length - 1,
    2,
  );
});

test('redundant workers tear down immediately and worker crash skips sibling tests in file', t => {
  const redundant = project(t, {
    'package.json': '{}',
    'helper.js': `
      const { test: base } = require('@playwright/test');
      module.exports = base.extend({
        w: [async ({}, use) => {
          console.log('EV:setup');
          await use('w');
          console.log('EV:teardown');
        }, { scope: 'worker' }],
      });
    `,
    'a.spec.js': `const test = require('./helper'); test('t1', async ({ w }) => { await new Promise(r => setTimeout(r, 300)); console.log('EV:done'); });`,
    'b.spec.js': `const test = require('./helper'); test('t2', async ({ w }) => { await new Promise(r => setTimeout(r, 900)); console.log('EV:done'); });`,
  });
  const redRes = redundant.run(['--workers=2', '--reporter=list']);
  assert.equal(redRes.status, 0, redRes.stdout + redRes.stderr);
  const events = redRes.stdout.split('\n').filter(l => l.startsWith('EV:'));
  assert.deepEqual(events, ['EV:setup', 'EV:setup', 'EV:done', 'EV:teardown', 'EV:done', 'EV:teardown']);

  const crash = project(t, {
    'package.json': '{}',
    'a.spec.js': `
      import { test } from '@playwright/test';
      if (process.env.TEST_WORKER_INDEX) process.exit(1);
      test('t1', () => {});
      test('t2', () => {});
    `,
  });
  const cRes = crash.run(['--reporter=json'], { TEST_WORKER_INDEX: undefined });
  assert.equal(cRes.status, 1);
  const report: { suites: { specs: { tests: { results: { status: string }[] }[] }[] }[] } = JSON.parse(cRes.stdout);
  const statuses = report.suites[0].specs.map(s => s.tests[0].results[0].status);
  assert.deepEqual(statuses, ['failed', 'skipped']);
});

test('SIGINT stops global setup/plugins, reports worker interrupt errors, ignores fast double SIGINT, and honors slow double SIGINT', async t => {
  const pluginSetup = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `
      export default {
        '@playwright/test': {
          plugins: [
            () => ({
              setup: async () => {
                console.log('Plugin1 setup');
                console.log('%%READY%%');
                await new Promise(r => setTimeout(r, 15000));
              },
              teardown: () => console.log('Plugin1 teardown'),
            }),
            () => ({
              setup: () => console.log('Plugin2 setup'),
              teardown: () => console.log('Plugin2 teardown'),
            }),
          ],
        },
      };
    `,
    'a.spec.ts': `import { test } from '@playwright/test'; test('ok', () => console.log('ran'));`,
  });
  const pChild = pluginSetup.start(['--workers=1']);
  const pWait = waitForOutput(pChild, '%%READY%%');
  await pWait.ready;
  pChild.kill('SIGINT');
  const pCode = await pWait.exited;
  assert.equal(pCode, 130, pWait.output());
  assert.ok(pWait.output().includes('Plugin1 setup'));
  assert.ok(pWait.output().includes('Plugin1 teardown'));
  assert.ok(!pWait.output().includes('Plugin2 setup'));

  const workerInt = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend<{ failOnStop: Promise<void> }>({
        failOnStop: async ({}, use) => {
          let reject!: (e: Error) => void;
          await use(new Promise<void>((_f, r) => { reject = r; }));
          reject(new Error('INTERRUPT_ERR'));
        },
      });
      test('interrupted', async ({ failOnStop }) => {
        console.log('%%READY%%');
        await failOnStop;
      });
    `,
  });
  const wChild = workerInt.start(['--workers=1']);
  const wWait = waitForOutput(wChild, '%%READY%%');
  await wWait.ready;
  wChild.kill('SIGINT');
  const wCode = await wWait.exited;
  assert.equal(wCode, 130, wWait.output());
  assert.ok(wWait.output().includes('Error: INTERRUPT_ERR'), wWait.output());

  const fastDouble = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default { globalTeardown: './td.ts' };`,
    'td.ts': `export default async () => { console.log('TD:start'); await new Promise(r => setTimeout(r, 300)); console.log('TD:end'); };`,
    'a.spec.ts': `import { test } from '@playwright/test'; test('wait', async () => { console.log('%%READY%%'); await new Promise(() => {}); });`,
  });
  const fChild = fastDouble.start(['--workers=1']);
  const fWait = waitForOutput(fChild, '%%READY%%');
  await fWait.ready;
  fChild.kill('SIGINT');
  fChild.kill('SIGINT');
  const fCode = await fWait.exited;
  assert.equal(fCode, 130, fWait.output());
  assert.ok(fWait.output().includes('TD:start') && fWait.output().includes('TD:end'), fWait.output());
});

test('test.step handles box: true on steps/soft expects, TimeoutError on step timeout, and fixture box true/self', t => {
  const stepBox = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onStepEnd(_t, _r, s) {
        if (s.category === 'test.step' || s.category === 'expect' || s.category === 'fixture') {
          const loc = s.location ? s.location.line : 0;
          const eloc = s.error && s.error.location ? s.error.location.line : 0;
          console.log('STEP:' + s.category + '|' + s.title + '|' + loc + '|' + eloc);
        }
      }
    };`,
    'playwright.config.ts': `export default { reporter: './rep.js' };`,
    'a.test.ts': [
      `import { test, expect } from '@playwright/test';`,
      `test('boxed', async () => {`,
      `  const helper = async () => {`,
      `    await test.step('boxed step', async () => {`,
      `      expect.soft(1).toBe(2);`,
      `    }, { box: true });`,
      `  };`,
      `  await helper();`,
      `});`,
    ].join('\n'),
  });
  const sbRes = stepBox.run();
  assert.equal(sbRes.status, 1);
  assert.ok(sbRes.stdout.includes('STEP:test.step|boxed step|8|8'), sbRes.stdout);
  assert.ok(sbRes.stdout.includes('STEP:expect|Expect "soft toBe"|5|8'), sbRes.stdout);

  const stepTimeout = project(t, {
    'package.json': '{}',
    'a.test.ts': [
      `import { test } from '@playwright/test';`,
      `test('step timeout', async () => {`,
      `  await test.step('slow', async () => {`,
      `    await new Promise(() => {});`,
      `  }, { timeout: 150 });`,
      `});`,
    ].join('\n'),
  });
  const stRes = stepTimeout.run(['--reporter=list']);
  assert.equal(stRes.status, 1);
  assert.ok(stRes.stdout.includes('TimeoutError: Step timeout of 150ms exceeded.'), stRes.stdout);
  assert.ok(stRes.stdout.includes("await test.step('slow'"), stRes.stdout);

  const fixBox = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      printsToStdio() { return true; }
      onStepBegin(_t, _r, s) {
        if (s.category === 'fixture' || s.category === 'test.step') {
          console.log('BEGIN:' + s.category + '|' + s.title);
        }
      }
    };`,
    'playwright.config.ts': `export default { reporter: './rep.js' };`,
    'a.test.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend<{ foo: number; bar: number; baz: number }>({
        foo: [async ({}, use) => { await test.step('in-foo', async () => {}); await use(1); }, { box: true }],
        bar: [async ({}, use) => { await test.step('in-bar', async () => {}); await use(2); }, { box: false }],
        baz: [async ({}, use) => { await test.step('in-baz', async () => {}); await use(3); }, { box: 'self' as unknown as boolean }],
      });
      test('fixtures', ({ foo, bar, baz }) => { void foo; void bar; void baz; });
    `,
  });
  const fbRes = fixBox.run();
  assert.equal(fbRes.status, 0, fbRes.stdout + fbRes.stderr);
  const begins = fbRes.stdout.split('\n').filter(l => l.startsWith('BEGIN:'));
  assert.deepEqual(begins, [
    'BEGIN:fixture|Fixture "bar"',
    'BEGIN:test.step|in-bar',
    'BEGIN:test.step|in-baz',
    'BEGIN:fixture|Fixture "bar"',
  ]);
});
