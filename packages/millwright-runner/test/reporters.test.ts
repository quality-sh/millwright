import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const runner = resolve(import.meta.dirname, '../src/runner.ts');
const runnerDir = resolve(import.meta.dirname, '..');

function project(t: TestContext, files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-rep-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(args: string[] = [], extraEnv: Record<string, string> = {}): SpawnSyncReturns<string> {
      const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '1', NODE_PATH: join(runnerDir, 'node_modules'), ...extraEnv };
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

test('dot reporter emits ANSI-colored symbols and wraps rows at 80 tests', t => {
  const p = project(t, {
    'package.json': '{}',
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      for (let i = 0; i < 82; i++) test('t' + i, () => expect(1).toBe(1));
      test('flaky', ({}, info) => expect(info.retry).toBe(1));
      test('fail', () => expect(1).toBe(2));
    `,
  });
  const res = p.run(['--reporter=dot', '--retries=1']);
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('\x1b[32m·\x1b[39m'), res.stdout);
  assert.ok(res.stdout.includes('\x1b[31mF\x1b[39m'), res.stdout);
  assert.ok(res.stdout.includes('\x1b[33m±\x1b[39m'), res.stdout);
  const plain = res.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(plain.includes('·'.repeat(80) + '\n··'), plain);
});

test('github reporter emits failure, slow-test, global-error and summary annotations', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { reportSlowTests: { max: 0, threshold: 50 } };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('slow pass', async () => { await new Promise(r => setTimeout(r, 80)); });
      test('fails', () => { expect(1).toBe(2); });
    `,
  });
  const res = p.run(['--reporter=dot,github', '--retries=1'], { GITHUB_WORKSPACE: p.cwd });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\n::error file=a\.spec\.js,title=a\.spec\.js:4:7 › fails,line=4,col=\d+::/);
  assert.ok(res.stdout.includes('Retry #1'), res.stdout);
  assert.match(res.stdout, /::warning title=Slow Test,file=a\.spec\.js::a\.spec\.js took/);
  assert.match(res.stdout, /::notice title=🎭 Playwright Run Summary::/);
  assert.ok(res.stdout.indexOf('::error ') < res.stdout.indexOf('::notice '), res.stdout);
});

test('junit reporter supports retries, stdout ANSI mode, CDATA escaping, project name, annotations, and attachments', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = {
      projects: [{ name: 'proj1' }],
      reporter: [['junit', { outputFile: 'out/report.xml', includeProjectInTestName: true, includeRetries: true }]],
    };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('flaky case', { annotation: { type: 'issue', description: 'GH-1' } }, async ({}, info) => {
        console.log('\\x1b[33mHello\\x1b[39m ]]>');
        await info.attach('note', { body: 'hi', contentType: 'text/plain' });
        info.attachments.push({ name: 'missing', path: info.outputPath('nope.txt'), contentType: 'text/plain' });
        expect(info.retry).toBe(1);
      });
      test('always fails', () => { expect(1).toBe(2); });
    `,
  });
  const res = p.run(['--retries=1']);
  assert.equal(res.status, 1);
  const xml = readFileSync(join(p.cwd, 'out/report.xml'), 'utf8');
  assert.ok(xml.includes('name="[proj1] flaky case"'), xml);
  assert.ok(xml.includes('<property name="issue" value="GH-1">'), xml);
  assert.ok(xml.includes('<system-out>\n<![CDATA['), xml);
  assert.ok(xml.includes('[33mHello[39m ]]&gt;'), xml);
  assert.ok(xml.includes('<flakyFailure'), xml);
  assert.ok(xml.includes('<rerunFailure'), xml);
  assert.ok(xml.includes('<stackTrace>'), xml);
  assert.ok(xml.includes('Warning: attachment'), xml);
});

test('testInfo.attach validates arguments and terminal failures render attachments', t => {
  const p = project(t, {
    'package.json': '{}',
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('bad name', async ({}, info) => { await info.attach(123); });
      test('both path and body', async ({}, info) => { await info.attach('x', { path: 'a', body: 'b' }); });
      test('empty path', async ({}, info) => { await info.attach('x', { path: '' }); });
      test('empty options passes', async ({}, info) => { await info.attach('empty-opts', {}); });
      test('renders attachments', async ({}, info) => {
        const filePath = info.outputPath('foo.txt');
        require('fs').writeFileSync(filePath, 'hello');
        await info.attach('note', { body: 'line1\\nline2', contentType: 'text/plain' });
        await info.attach('empty');
        await info.attach('../../../test', { path: filePath });
        await info.attach('', { path: filePath });
        expect(1).toBe(2);
      });
    `,
  });
  const res = p.run(['--reporter=list']);
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('"name" should be string.'), res.stdout);
  assert.ok(res.stdout.includes('Exactly one of "path" and "body" must be specified'), res.stdout);
  assert.match(res.stdout, /ENOENT: no such file or directory, copyfile ''/);
  assert.match(res.stdout, /1 passed/);
  assert.match(res.stdout, /attachment #1: note \(text\/plain\)/);
  assert.match(res.stdout, /line1/);
  assert.match(res.stdout, /^.*attachment #2: empty \(text\/plain\).*\n.*──────/m);
  assert.match(res.stdout, /attachment #3: \.\.\/\.\.\/\.\.\/test \(text\/plain\)/);
  assert.ok(res.stdout.includes('attachments/-test-'), res.stdout);
  assert.match(res.stdout, /attachment #4: {2}\(text\/plain\)/);
  assert.ok(res.stdout.includes('attachments/-'), res.stdout);
});

test('base, json, onend, and line reporters handle causes, tags, slow tests, step headers, and reporter throws', t => {
  const p = project(t, {
    'package.json': '{}',
    'node_modules/utils/index.js': `exports.boom = () => { throw new Error('outer', { cause: new Error('inner') }); };`,
    'playwright.config.js': `module.exports = {
      reporter: [['json', { outputFile: 'res.json' }]],
      reportSlowTests: { max: 0, threshold: 40 },
    };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      const { boom } = require('utils');
      test('tagged slow', { tag: ['@t1'] }, async () => { await new Promise(r => setTimeout(r, 60)); });
      test('nested fail', async () => {
        await test.step('outer', async () => {
          await test.step('inner', async () => { boom(); });
        });
      });
      test('two failed steps', async () => {
        await test.step('outer', async () => {
          await test.step('inner1', () => { expect.soft(1).toBe(2); });
          await test.step('inner2', () => { expect.soft(1).toBe(2); });
        });
      });
      test('step plus top soft', async () => {
        await test.step('outer', async () => {
          await test.step('inner', () => { expect.soft(1).toBe(2); });
        });
        expect.soft(1).toBe(2);
      });
      test('stdout chunks', () => {
        process.stdout.write('one');
        process.stdout.write('two');
        console.log('full-line');
      });
    `,
    'b.spec.js': `
      const { test } = require('@playwright/test');
      test.describe.parallel('par', () => {
        test('slow par', async () => { await new Promise(r => setTimeout(r, 60)); });
      });
    `,
  });
  const res = p.run(['--retries=1']);
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('[1/6]'), res.stdout);
  assert.ok(res.stdout.includes('(retries)'), res.stdout);
  assert.ok(res.stdout.includes('@t1'), res.stdout);
  assert.ok(res.stdout.includes('[cause]: Error: inner'), res.stdout);
  assert.ok(res.stdout.includes('utils/index.js'), res.stdout);
  assert.ok(res.stdout.includes('Slow test file: a.spec.js'), res.stdout);
  assert.ok(!res.stdout.includes('Slow test file: b.spec.js'), res.stdout);
  assert.ok(res.stdout.includes('nested fail › outer › inner ──'), res.stdout);
  assert.ok(res.stdout.includes('two failed steps › outer ──'), res.stdout);
  assert.ok(res.stdout.includes('step plus top soft ──'), res.stdout);
  assert.ok(res.stdout.includes('stdout chunks\none\n\ntwo\n\nfull-line'), res.stdout);

  const throwing = project(t, {
    'package.json': '{}',
    'bad-rep.js': `module.exports = class { onTestEnd() { throw new Error('rep boom'); } };`,
    'playwright.config.js': `module.exports = { reporter: [['./bad-rep.js']] };`,
    'a.spec.js': `const { test } = require('@playwright/test'); test('ok', () => {});`,
  });
  const badRes = throwing.run();
  assert.equal(badRes.status, 1, badRes.stdout + badRes.stderr);
});
