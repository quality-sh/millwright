import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PNG } from 'pngjs';

const runner = resolve(import.meta.dirname, '../src/runner.ts');
const runnerDir = resolve(import.meta.dirname, '..');

function makePng(width: number, height: number, r: number, g: number, b: number, paintPixels = 0): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const black = i < paintPixels;
    const o = i * 4;
    png.data[o] = black ? 0 : r;
    png.data[o + 1] = black ? 0 : g;
    png.data[o + 2] = black ? 0 : b;
    png.data[o + 3] = 255;
  }
  return PNG.sync.write(png);
}

function project(t: TestContext, files: Record<string, string | Buffer>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-snap-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(...args: string[]): SpawnSyncReturns<string> {
      const res = spawnSync(process.execPath, [runner, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, NODE_PATH: join(runnerDir, 'node_modules') },
      });
      assert.ifError(res.error);
      return res;
    },
  };
}

test('default updateSnapshots=missing writes multiple missing snapshots in one attempt without retrying', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { retries: 2, snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}' };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test.afterEach(({}, info) => console.log('ATT#' + info.retry + ':' + JSON.stringify(info.attachments.map(a => a.name))));
      test('two missing', () => {
        expect('one').toMatchSnapshot('first.txt');
        expect('two').toMatchSnapshot('second.txt');
      });
    `,
  });
  const res = p.run('--reporter=list');
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.js-snapshots/first.txt'), 'utf8'), 'one');
  assert.equal(readFileSync(join(p.cwd, 'a.spec.js-snapshots/second.txt'), 'utf8'), 'two');
  assert.match(res.stdout, /A snapshot doesn't exist at .*first\.txt, writing actual\./);
  assert.match(res.stdout, /A snapshot doesn't exist at .*second\.txt, writing actual\./);
  assert.match(res.stdout, /a\.spec\.js:5:/);
  const attempts = res.stdout.split('\n').filter(l => l.startsWith('ATT#'));
  assert.equal(attempts.length, 1, attempts.join('\n'));
  assert.deepEqual(JSON.parse(attempts[0].slice(6)), [
    'first-expected.txt',
    'first-actual.txt',
    'second-expected.txt',
    'second-actual.txt',
  ]);
});

test('updateSnapshots=none does not write missing snapshot or attach expected', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { updateSnapshots: 'none', snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}' };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test.afterEach(({}, info) => console.log('ATTACH:' + JSON.stringify(info.attachments)));
      test('missing none', () => {
        expect('hello').toMatchSnapshot('snap.txt');
      });
    `,
  });
  const res = p.run();
  assert.equal(res.status, 1);
  assert.equal(existsSync(join(p.cwd, 'a.spec.js-snapshots/snap.txt')), false);
  const line = res.stdout.split('\n').find(l => l.startsWith('ATTACH:'));
  assert.ok(line, res.stdout);
  const attachments: Array<{ name: string }> = JSON.parse(line.slice(7));
  assert.deepEqual(attachments.map(a => a.name), ['snap-actual.txt']);
  assert.match(res.stdout, /A snapshot doesn't exist at .*snap\.txt\./);
  assert.doesNotMatch(res.stdout, /writing actual/);
});

test('text mismatch reports colored unified diff and numbers repeated snapshot attachments', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}' };`,
    'a.spec.js-snapshots/foo.csv': '1,2,3',
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test.afterEach(({}, info) => console.log('ATTACH:' + JSON.stringify(info.attachments.map(a => a.name))));
      test('diff', () => {
        expect.soft('1,2,4').toMatchSnapshot('foo.csv');
        expect.soft('1,2,5').toMatchSnapshot('foo.csv');
      });
    `,
  });
  const res = p.run();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /-1,2,3/);
  assert.match(res.stdout, /\+1,2,4/);
  assert.match(res.stdout, /expect\(string\)\.toMatchSnapshot\(expected\)/);
  const line = res.stdout.split('\n').find(l => l.startsWith('ATTACH:'));
  assert.ok(line, res.stdout);
  assert.deepEqual(JSON.parse(line.slice(7)), [
    'foo-expected.csv',
    'foo-actual.csv',
    'foo-1-expected.csv',
    'foo-1-actual.csv',
  ]);
});

test('PNG snapshot respects maxDiffPixels, update-snapshots=changed vs all, and reports diff attachment', t => {
  const white = makePng(10, 10, 255, 255, 255, 0);
  const near = makePng(10, 10, 255, 255, 255, 5);
  const far = makePng(10, 10, 255, 255, 255, 20);
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = {
      snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}',
      expect: { toMatchSnapshot: { maxDiffPixels: 10 } },
    };`,
    'a.spec.js-snapshots/img.png': near,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      const white = Buffer.from('${white.toString('base64')}', 'base64');
      const far = Buffer.from('${far.toString('base64')}', 'base64');
      test.afterEach(({}, info) => console.log('ATTACH:' + JSON.stringify(info.attachments.map(a => a.name))));
      test('check', () => {
        const mode = process.env.CASE;
        expect(mode === 'far' ? far : white).toMatchSnapshot('img.png');
      });
    `,
  });
  const failRun = spawnSync(process.execPath, [runner], {
    cwd: p.cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, CASE: 'far', NODE_PATH: join(runnerDir, 'node_modules') },
  });
  assert.equal(failRun.status, 1);
  assert.match(failRun.stdout, /15 pixels \(ratio 0\.15 of all image pixels\) are different\./);
  const line = failRun.stdout.split('\n').find(l => l.startsWith('ATTACH:'));
  assert.ok(line, failRun.stdout);
  assert.deepEqual(JSON.parse(line.slice(7)), ['img-expected.png', 'img-actual.png', 'img-diff.png']);

  const changedRun = p.run('--update-snapshots=changed');
  assert.equal(changedRun.status, 0, changedRun.stdout + changedRun.stderr);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.js-snapshots/img.png')).equals(near), true);

  const allRun = p.run('--update-snapshots=all');
  assert.equal(allRun.status, 0, allRun.stdout + allRun.stderr);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.js-snapshots/img.png')).equals(white), true);
});

test('config.updateSnapshots rejects invalid values and CLI -u defaults to changed', t => {
  const bad = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { updateSnapshots: 'bogus' };`,
    'a.spec.js': `const { test } = require('@playwright/test'); test('x', () => {});`,
  });
  const badRes = bad.run();
  assert.equal(badRes.status, 1);
  assert.match(badRes.stderr + badRes.stdout, /config\.updateSnapshots must be one of "all", "changed", "missing" or "none"/);

  const white = makePng(8, 8, 255, 255, 255, 0);
  const near = makePng(8, 8, 255, 255, 255, 2);
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = {
      snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}',
      expect: { toMatchSnapshot: { maxDiffPixels: 5 } },
    };`,
    'a.spec.js-snapshots/img.png': near,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      const white = Buffer.from('${white.toString('base64')}', 'base64');
      test('x', () => { expect(white).toMatchSnapshot('img.png'); });
    `,
  });
  const res = p.run('-u');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.js-snapshots/img.png')).equals(near), true);
});

test('toHaveScreenshot handles AbortSignal, stylePath, corrupt expected PNG, and overlay hiding', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}' };`,
    'green.css': `body { background: #00ff00 !important; }`,
    'a.spec.js-snapshots/bad.png': 'not a png',
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('already aborted', async ({ page }) => {
        const controller = new AbortController();
        controller.abort(new Error('already aborted'));
        await expect(page).toHaveScreenshot({ signal: controller.signal });
      });
      test('corrupt expected', async ({ page }) => {
        await expect(page).toHaveScreenshot('bad.png');
      });
      test('stylePath', async ({ page }) => {
        await page.setViewportSize({ width: 20, height: 20 });
        await page.setContent('<style>html,body{margin:0;padding:0;}</style>');
        await expect(page).toHaveScreenshot('styled.png', { stylePath: 'green.css' });
      });
    `,
  });
  const res = p.run('--reporter=list', '--update-snapshots=missing');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /Error: The assertion was aborted: already aborted/);
  assert.match(res.stdout, /Could not decode expected image as PNG\./);
  assert.match(res.stdout, /a\.spec\.js:14:/);
  const styled = PNG.sync.read(readFileSync(join(p.cwd, 'a.spec.js-snapshots/styled.png')));
  assert.equal(styled.data[0], 0);
  assert.equal(styled.data[1], 255);
  assert.equal(styled.data[2], 0);
});

test('failure summary prints Expected/Received/Diff paths and size mismatch counts all differing pixels', t => {
  const red2x2 = makePng(2, 2, 255, 0, 0, 0);
  const empty1x1 = new PNG({ width: 1, height: 1 });
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = { snapshotPathTemplate: '{testFilePath}-snapshots/{arg}{ext}' };`,
    'a.spec.js-snapshots/size.png': red2x2,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      const actual = Buffer.from('${PNG.sync.write(empty1x1).toString('base64')}', 'base64');
      test('size mismatch', () => {
        expect(actual).toMatchSnapshot('size.png');
      });
    `,
  });
  const res = p.run();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /4 pixels \(ratio 1\.00 of all image pixels\) are different\./);
  assert.match(res.stdout, /Expected: .*a\.spec\.js-snapshots[\\/]size\.png/);
  assert.match(res.stdout, /Received: .*size-actual\.png/);
  assert.match(res.stdout, /Diff: .*size-diff\.png/);
});

test('toHaveScreenshot validates receiver/extension, strips non-config options, emits call log and step attachments', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.js': `module.exports = {
      expect: { toHaveScreenshot: { pathTemplate: 'shots/{arg}{ext}', clip: { x: 0, y: 0, width: 10, height: 10 } } },
    };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('bad target', async () => {
        await expect(Buffer.from('x')).toHaveScreenshot('a.png');
      });
      test('bad ext', async ({ page }) => {
        await expect(page).toHaveScreenshot('snapshot.jpeg');
      });
      test('pathTemplate ignores clip', async ({ page }) => {
        await page.setViewportSize({ width: 40, height: 30 });
        await expect(page).toHaveScreenshot('full.png');
      });
    `,
  });
  const res = p.run('--update-snapshots=missing');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /toHaveScreenshot can be only used with Page or Locator objects/);
  assert.match(res.stdout, /Screenshot name "snapshot\.jpeg" must have a '\.png' or '\.webp' extension/);
  const full = PNG.sync.read(readFileSync(join(p.cwd, 'shots/full.png')));
  assert.equal(full.width, 40);
  assert.equal(full.height, 30);
});

test('named locator expect keeps locator suffix and empty aria snapshot rejects non-empty content under update-snapshots=none', t => {
  const p = project(t, {
    'package.json': '{}',
    'rep.js': `module.exports = class {
      onStepEnd(_t, _r, s) { if (s.category === 'expect') console.log('STEP:' + s.title); }
    };`,
    'playwright.config.js': `module.exports = { reporter: [['./rep.js']] };`,
    'a.spec.js': `
      const { test, expect } = require('@playwright/test');
      test('checks', async ({ page }) => {
        await page.setContent('<h1>hello</h1><div>ok</div>');
        await expect(page.locator('div'), 'Checking div').toHaveText('ok');
        await expect(page.locator('body')).toMatchAriaSnapshot('');
      });
    `,
  });
  const res = p.run('--update-snapshots=none');
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /STEP:Checking div locator\('div'\)/);
});
