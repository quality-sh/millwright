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
  const cwd = mkdtempSync(join(tmpdir(), 'mw-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(args: string[] = [], extraEnv: Record<string, string | undefined> = {}): SpawnSyncReturns<string> {
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: join(runnerDir, 'node_modules') };
      delete env.NO_COLOR;
      delete env.CI;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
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

test('testMatch and CLI filters match absolute paths, regex args, dot-files, dot-dirs, JS/TS only, and sourcemapped names', t => {
  const abs = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `import * as path from 'node:path'; export default { testDir: path.join(__dirname, 'dir'), testMatch: /dir\\/a/ };`,
    'dir/a.test.ts': `import { test } from '@playwright/test'; test('ok', () => {});`,
    'dir/b.test.ts': `import { test } from '@playwright/test'; test('no', () => {});`,
  });
  const absRes = abs.run(['--reporter=list']);
  assert.equal(absRes.status, 0, absRes.stdout + absRes.stderr);
  assert.match(absRes.stdout, /1 passed/);

  const regex = project(t, {
    'package.json': '{}',
    'dir/filea.test.ts': `import { test } from '@playwright/test'; test('a', () => {});`,
    'filea.test.ts': `import { test } from '@playwright/test'; test('b', () => {});`,
    'weird:file.test.ts': `import { test } from '@playwright/test'; test('c', () => {});`,
  });
  const r1 = regex.run(['--reporter=list', '/filea.*ts/']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /2 passed/);
  const r2 = regex.run(['--reporter=list', '/weird:file\\.test\\.ts/']);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /1 passed/);

  const ext = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default { testMatch: /foobar/ };`,
    'foobar.test.ts': `import { test } from '@playwright/test'; test('ts', () => {});`,
    'foobar.test.ts-snapshots/img.png': `<not-valid-js!`,
  });
  const extRes = ext.run(['--reporter=list']);
  assert.equal(extRes.status, 0, extRes.stdout + extRes.stderr);
  assert.match(extRes.stdout, /1 passed/);

  const dots = project(t, {
    'package.json': '{}',
    '.a.test.ts': `import { test } from '@playwright/test'; test('dotfile', () => {});`,
    '.dir/b.test.ts': `import { test } from '@playwright/test'; test('dotdir', () => {});`,
  });
  const dotRes = dots.run(['--reporter=list']);
  assert.equal(dotRes.status, 0, dotRes.stdout + dotRes.stderr);
  assert.match(dotRes.stdout, /2 passed/);

  const sm = Buffer.from(JSON.stringify({ version: 3, sources: ['gherkin.feature'], mappings: 'AAAAA' })).toString('base64');
  const sm2 = Buffer.from(JSON.stringify({ version: 3, sources: ['other.feature'], mappings: 'AAAAA' })).toString('base64');
  const mapped = project(t, {
    'package.json': '{}',
    'gherkin.spec.js': `import { test } from '@playwright/test';\ntest('run', () => {});\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${sm}\n`,
    'other.spec.js': `throw new Error('should not load');\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${sm2}\n`,
  });
  const mapRes = mapped.run(['--reporter=list', 'gherkin.feature']);
  assert.equal(mapRes.status, 0, mapRes.stdout + mapRes.stderr);
  assert.match(mapRes.stdout, /1 passed/);
  assert.ok(!mapRes.stdout.includes('should not load'));
});

test('gitignore respects comments, indented rules, and negations inside ignored directories', t => {
  const p = project(t, {
    'package.json': '{}',
    '.gitignore': `\n      # A comment\n      dir1/\n      /dir2\n      #a.spec.js\n      !dir1/foo/a.spec.js\n`,
    'a.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:a'));`,
    'dir1/a.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:dir1'));`,
    'dir1/foo/a.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:dir1/foo'));`,
    'dir2/a.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:dir2'));`,
    'dir3/.gitignore': `\n      b.*.js\n`,
    'dir3/a.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:dir3/a'));`,
    'dir3/b.spec.js': `import { test } from '@playwright/test'; test('pass', () => console.log('HIT:dir3/b'));`,
  });
  const res = p.run(['--workers=1', '--reporter=list']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /3 passed/);
  assert.ok(res.stdout.includes('HIT:a'));
  assert.ok(res.stdout.includes('HIT:dir1/foo'));
  assert.ok(res.stdout.includes('HIT:dir3/a'));
  assert.ok(!res.stdout.includes('HIT:dir1\n'));
  assert.ok(!res.stdout.includes('HIT:dir2'));
  assert.ok(!res.stdout.includes('HIT:dir3/b'));
});

test('tags support config.tag, enforce @ prefix, and propagate into testInfo.tags', t => {
  const ok = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default { tag: ['@global1', '@global2'] };`,
    'a.test.ts': `
      import { test, expect } from '@playwright/test';
      test.describe('suite @inline', { tag: '@tag1' }, () => {
        test('case', ({}, info) => {
          expect(info.tags).toStrictEqual(['@global1', '@global2', '@inline', '@tag1']);
        });
      });
    `,
  });
  const okRes = ok.run(['--reporter=list']);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);

  const bad = project(t, {
    'package.json': '{}',
    'a.test.ts': `import { test } from '@playwright/test'; test('t', { tag: 'missing' }, () => {});`,
  });
  const badRes = bad.run(['--reporter=list']);
  assert.equal(badRes.status, 1);
  assert.ok((badRes.stdout + badRes.stderr).includes("Error: Tag must start with '@'"));
});

test('describe.parallel inside describe.serial throws and async describe late test() hints at async callbacks', t => {
  const nested = project(t, {
    'package.json': '{}',
    'a.test.ts': `
      import { test } from '@playwright/test';
      test.describe.serial('s', () => {
        test.describe.parallel('p', () => {});
      });
    `,
  });
  const nRes = nested.run(['--reporter=list']);
  assert.equal(nRes.status, 1);
  assert.ok((nRes.stdout + nRes.stderr).includes('Error: describe.parallel cannot be nested inside describe.serial'));

  const asyncDesc = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test } from '@playwright/test';
      test.describe('async', async () => {
        await Promise.resolve();
        test('late', () => {});
      });
    `,
  });
  const aRes = asyncDesc.run(['--reporter=list']);
  assert.equal(aRes.status, 1);
  assert.ok((aRes.stdout + aRes.stderr).includes('Playwright Test did not expect test() to be called here.'));
  assert.ok((aRes.stdout + aRes.stderr).includes('async test.describe()'));
});

test('expect.poll validates callback, reports intermediate result on test timeout, and toPass stops after test ends', t => {
  const bad = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test } from '@playwright/test';
      test('bad poll', async () => {
        await (test.expect.poll as unknown as (v: unknown) => { toBe: (n: number) => Promise<void> })(false).toBe(3);
      });
    `,
  });
  const bRes = bad.run(['--reporter=list']);
  assert.equal(bRes.status, 1);
  assert.ok(bRes.stdout.includes('Error: `expect.poll()` accepts only function as a first argument'), bRes.stdout);

  const spill = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test } from '@playwright/test';
      test('poll spill', async () => {
        await test.expect.poll(() => 3).toBe(2);
      });
    `,
  });
  const sRes = spill.run(['--reporter=list', '--timeout=1200']);
  assert.equal(sRes.status, 1);
  assert.ok(sRes.stdout.includes('Expected: 2') && sRes.stdout.includes('Received: 3'), sRes.stdout);

  const stop = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      let log: string[] | undefined;
      test('spill toPass', async () => {
        expect(() => {
          log?.push('poll');
          throw new Error('Polling');
        }).toPass().catch(() => {});
      });
      test('should not see toPass', async () => {
        log = [];
        await new Promise(r => setTimeout(r, 400));
        expect(log.length).toBe(0);
      });
    `,
  });
  const tRes = stop.run(['--workers=1', '--reporter=list']);
  assert.equal(tRes.status, 0, tRes.stdout + tRes.stderr);
  assert.match(tRes.stdout, /2 passed/);
});

test('stdio respects config.quiet, defaults DEBUG_COLORS=1 unless 0, and config.argv prints from globalSetup', t => {
  const quiet = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default { quiet: true };`,
    'a.spec.js': `
      import { test } from '@playwright/test';
      test('quiet test', () => {
        console.log('%%hidden-out');
        console.error('%%hidden-err');
      });
    `,
  });
  const qRes = quiet.run(['--reporter=list']);
  assert.equal(qRes.status, 0, qRes.stdout + qRes.stderr);
  assert.ok(!qRes.stdout.includes('%%hidden'));
  assert.ok(!qRes.stderr.includes('%%hidden'));

  const dbg = project(t, {
    'package.json': '{}',
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('env', () => {
        console.log('DEBUG_COLORS=' + String(process.env.DEBUG_COLORS));
        expect(true).toBe(true);
      });
    `,
  });
  const d1 = dbg.run(['--reporter=list'], { DEBUG_COLORS: undefined });
  assert.equal(d1.status, 0, d1.stdout + d1.stderr);
  assert.ok(d1.stdout.includes('DEBUG_COLORS=1'), d1.stdout);
  const d2 = dbg.run(['--reporter=list'], { DEBUG_COLORS: '0' });
  assert.equal(d2.status, 0, d2.stdout + d2.stderr);
  assert.ok(d2.stdout.includes('DEBUG_COLORS=0'), d2.stdout);

  const argvProj = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default { globalSetup: './setup.ts', reporter: [['./rep.ts'], ['./json-like.ts']] };`,
    'setup.ts': `export default (c: { argv: string[] }) => console.log('SETUP_ARG=' + c.argv.includes('--build=/x'));`,
    'rep.ts': `export default class { onBegin(c: { argv: string[] }) { console.log('REP_ARG=' + c.argv.includes('--build=/x')); } }`,
    'json-like.ts': `export default class { printsToStdio() { return false; } onStdOut() {} }`,
    'a.test.ts': `import { test } from '@playwright/test'; test('ok', () => {});`,
  });
  const aRes = argvProj.run(['--', '--build=/x']);
  assert.equal(aRes.status, 0, aRes.stdout + aRes.stderr);
  assert.ok(aRes.stdout.includes('SETUP_ARG=true'), aRes.stdout);
  assert.ok(aRes.stdout.includes('REP_ARG=true'), aRes.stdout);
});

test('plugins run setup and teardown in LIFO order even on teardown errors and only-changed wraps git errors', t => {
  const plugins = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `
      const plugins = [1, 2, 3].map(i => () => ({
        setup: () => console.log('STEP:setup-' + i),
        teardown: () => {
          console.log('STEP:teardown-' + i);
          throw new Error('failed teardown ' + i);
        },
      }));
      export default { '@playwright/test': { plugins } };
    `,
    'a.test.ts': `import { test } from '@playwright/test'; test('ok', () => {});`,
  });
  const pRes = plugins.run(['--reporter=list']);
  assert.equal(pRes.status, 1);
  const steps = pRes.stdout.split('\n').filter(l => l.startsWith('STEP:'));
  assert.deepEqual(steps, [
    'STEP:setup-1',
    'STEP:setup-2',
    'STEP:setup-3',
    'STEP:teardown-3',
    'STEP:teardown-2',
    'STEP:teardown-1',
  ]);
  const combined = pRes.stdout + pRes.stderr;
  assert.ok(combined.includes('Error: failed teardown 1'));
  assert.ok(combined.includes('Error: failed teardown 2'));
  assert.ok(combined.includes('Error: failed teardown 3'));

  const gitErr = project(t, {
    'package.json': '{}',
    'a.test.ts': `import { test } from '@playwright/test'; test('ok', () => {});`,
  });
  spawnSync('git', ['init'], { cwd: gitErr.cwd });
  const gRes = gitErr.run(['--only-changed=no-such-ref-xyz']);
  assert.equal(gRes.status, 1);
  const gOut = gRes.stdout + gRes.stderr;
  assert.ok(gOut.includes('Cannot detect changed files for --only-changed mode'), gOut);
  assert.ok(gOut.includes('git diff no-such-ref-xyz --name-only'), gOut);
});
