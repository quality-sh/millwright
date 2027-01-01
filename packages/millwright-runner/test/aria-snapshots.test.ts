import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const runner = resolve(import.meta.dirname, '../src/runner.ts');
const runnerDir = resolve(import.meta.dirname, '..');

function project(t: TestContext, files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mw-aria-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    run(args: string[] = []): SpawnSyncReturns<string> {
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: join(runnerDir, 'node_modules') };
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

test('file ARIA snapshots generate multiple missing, auto-name, preserve .yml compat, and honor update modes', t => {
  const p = project(t, {
    'package.json': '{}',
    'a.spec.ts-snapshots/compat-1.yml': '- heading "old"\n',
    'a.spec.ts-snapshots/keep.aria.yml': '- heading "hello world"\n',
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('auto and named', async ({ page }) => {
        await page.setContent('<h1>one</h1>');
        await expect(page).toMatchAriaSnapshot({ name: 'n1.aria.yml' });
        await page.setContent('<h1>two</h1>');
        await expect(page).toMatchAriaSnapshot({ name: 'n2.aria.yml' });
        await expect(page).toMatchAriaSnapshot();
      });
      test('compat', async ({ page }) => {
        await page.setContent('<h1>new</h1>');
        await expect(page.locator('body')).toMatchAriaSnapshot();
      });
      test('keep matching', async ({ page }) => {
        await page.setContent('<h1>hello world</h1>');
        await expect(page).toMatchAriaSnapshot({ name: 'keep.aria.yml' });
      });
    `,
  });
  const missing = p.run(['--grep', 'auto and named']);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.ok(missing.stdout.includes("A snapshot doesn't exist at a.spec.ts-snapshots/n1.aria.yml, writing actual"), missing.stdout);
  assert.ok(missing.stdout.includes("A snapshot doesn't exist at a.spec.ts-snapshots/n2.aria.yml, writing actual"), missing.stdout);
  assert.ok(missing.stdout.includes("A snapshot doesn't exist at a.spec.ts-snapshots/auto-and-named-1.aria.yml, writing actual"), missing.stdout);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.ts-snapshots/n1.aria.yml'), 'utf8'), '- heading "one" [level=1]');
  assert.equal(readFileSync(join(p.cwd, 'a.spec.ts-snapshots/auto-and-named-1.aria.yml'), 'utf8'), '- heading "two" [level=1]');

  const changed = p.run(['--grep', 'compat|keep matching', '--update-snapshots=changed']);
  assert.equal(changed.status, 0, changed.stdout + changed.stderr);
  assert.ok(changed.stdout.includes('A snapshot is generated at a.spec.ts-snapshots/compat-1.yml.'), changed.stdout);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.ts-snapshots/compat-1.yml'), 'utf8'), '- heading "new" [level=1]');
  assert.equal(readFileSync(join(p.cwd, 'a.spec.ts-snapshots/keep.aria.yml'), 'utf8').trim(), '- heading "hello world"');

  const all = p.run(['--grep', 'keep matching', '--update-snapshots=all']);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.ok(all.stdout.includes('A snapshot is generated at a.spec.ts-snapshots/keep.aria.yml.'), all.stdout);
  assert.equal(readFileSync(join(p.cwd, 'a.spec.ts-snapshots/keep.aria.yml'), 'utf8'), '- heading "hello world" [level=1]');
});

test('toMatchAriaSnapshot respects children equal, deep-equal, inline /children overrides, project config, and timeout format', t => {
  const p = project(t, {
    'package.json': '{}',
    'playwright.config.ts': `export default {
      projects: [
        { name: 'eq', expect: { toMatchAriaSnapshot: { children: 'equal' } } },
        { name: 'deep', expect: { toMatchAriaSnapshot: { children: 'deep-equal' } } },
      ],
    };`,
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('root extra', async ({ page }) => {
        await page.setContent('<h1>Title</h1><p>Paragraph</p>');
        await expect(page).toMatchAriaSnapshot('- heading "Title" [level=1]', { timeout: 1 });
      });
      test('nested extra', async ({ page }) => {
        await page.setContent('<ul><li><ul><li>1.1</li><li>1.2</li></ul></li></ul>');
        await expect(page.locator('body')).toMatchAriaSnapshot(\`
          - list:
            - listitem:
              - list:
                - listitem: "1.1"
        \`, { timeout: 1 });
      });
      test('inline contain override', async ({ page }) => {
        await page.setContent('<ul><li>One</li><li>Two</li><li>Three</li></ul>');
        await expect(page.locator('body')).toMatchAriaSnapshot(\`
          - list:
            - /children: contain
            - listitem: "One"
            - listitem: "Three"
        \`);
      });
      test('top-level equal overrides deep-equal', async ({ page }) => {
        await page.setContent('<ul><li>One</li><li>Two</li></ul>');
        await expect(page.locator('body')).toMatchAriaSnapshot(\`
          - /children: equal
          - list:
            - listitem: "One"
        \`);
      });
    `,
  });
  const eqRes = p.run(['--project=eq', '--grep', 'root extra']);
  assert.equal(eqRes.status, 1);
  assert.ok(eqRes.stdout.includes('expect(page).toMatchAriaSnapshot(expected) failed'), eqRes.stdout);
  assert.ok(eqRes.stdout.includes('+ - paragraph: Paragraph'), eqRes.stdout);
  assert.ok(eqRes.stdout.includes('Timeout:  1ms'), eqRes.stdout);
  assert.ok(eqRes.stdout.includes('Expect "toMatchAriaSnapshot"'), eqRes.stdout);

  const deepRes = p.run(['--project=deep', '--grep', 'nested extra']);
  assert.equal(deepRes.status, 1);
  assert.ok(deepRes.stdout.includes('expect(locator).toMatchAriaSnapshot(expected) failed'), deepRes.stdout);
  assert.ok(deepRes.stdout.includes('+       - listitem: "1.2"'), deepRes.stdout);

  const override1 = p.run(['--project=eq', '--grep', 'inline contain override']);
  assert.equal(override1.status, 0, override1.stdout + override1.stderr);

  const override2 = p.run(['--project=deep', '--grep', 'top-level equal overrides deep-equal']);
  assert.equal(override2.status, 0, override2.stdout + override2.stderr);
});

test('inline ARIA rebaseline generates unified patch with regex generalization, deduplicates projects, and skips missing locator', t => {
  const p = project(t, {
    'package.json': '{}',
    '.git/marker': '',
    'playwright.config.ts': `export default { projects: [{ name: 'p1' }, { name: 'p2' }] };`,
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('regex and options', async ({ page }) => {
        await page.setContent(\`<ul>
          <li>Item 1</li>
          <li>Time 15:30</li>
          <li>Year 2022</li>
          <li>Duration 12ms</li>
          <li>2,333.79</li>
          <li>/Regex 22ms/</li>
        </ul>\`);
        await expect(page.locator('body')).toMatchAriaSnapshot(\`\`, { timeout: 2500 });
      });
    `,
  });
  const res = p.run();
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('Error: A snapshot is not provided, generating new baseline.'), res.stdout);
  assert.ok(res.stdout.includes('New baselines created for:\n\n  a.spec.ts\n\n  git apply test-results/rebaselines.patch'), res.stdout);
  const patchPath = join(p.cwd, 'test-results/rebaselines.patch');
  const patch = readFileSync(patchPath, 'utf8');
  assert.ok(patch.includes('- listitem: Item 1'), patch);
  assert.ok(patch.includes('- listitem: /Time \\\\d+:\\\\d+/'), patch);
  assert.ok(patch.includes('- listitem: /Year \\\\d+/'), patch);
  assert.ok(patch.includes('- listitem: /Duration \\\\d+[hmsp]+/'), patch);
  assert.ok(patch.includes('- listitem: /\\\\d+,\\\\d+\\\\.\\\\d+/'), patch);
  assert.ok(patch.includes('- listitem: /\\\\/Regex \\\\d+[hmsp]+\\\\//'), patch);
  assert.ok(patch.includes(', { timeout: 2500 });'), patch);

  execSync(`patch -p1 < "${patchPath}"`, { cwd: p.cwd });
  const rerun = p.run();
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);

  const missingEl = project(t, {
    'package.json': '{}',
    '.git/marker': '',
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('no element', async ({ page }) => {
        await page.setContent('<h1>hello</h1>');
        await expect(page.locator('div')).toMatchAriaSnapshot('- heading', { timeout: 300 });
      });
    `,
  });
  const noElRes = missingEl.run(['--update-snapshots=all']);
  assert.equal(noElRes.status, 1);
  assert.equal(existsSync(join(missingEl.cwd, 'test-results/rebaselines.patch')), false);
  assert.ok(noElRes.stdout.includes('Expected: "- heading"'), noElRes.stdout);
  assert.ok(noElRes.stdout.includes('Error: element(s) not found'), noElRes.stdout);
});

test('update-source-method supports overwrite (CLI and config) and 3way conflict markers', t => {
  const source = `
        import { test, expect } from '@playwright/test';
        test('test', async ({ page }) => {
          await page.setContent('<h1>hello</h1>');
          await expect(page.locator('body')).toMatchAriaSnapshot(\`
            - heading "world"
          \`);
        });
      `;
  const pOverwrite = project(t, {
    'package.json': '{}',
    '.git/marker': '',
    'playwright.config.ts': `export default { updateSourceMethod: 'overwrite' };`,
    'a.spec.ts': source,
  });
  const overRes = pOverwrite.run(['--update-snapshots=all']);
  assert.equal(overRes.status, 0, overRes.stdout + overRes.stderr);
  assert.equal(existsSync(join(pOverwrite.cwd, 'test-results/rebaselines.patch')), false);
  assert.ok(overRes.stdout.includes('New baselines created for:\n\n  a.spec.ts\n'), overRes.stdout);
  assert.ok(readFileSync(join(pOverwrite.cwd, 'a.spec.ts'), 'utf8').includes('- heading "hello" [level=1]'));

  const p3way = project(t, {
    'package.json': '{}',
    '.git/marker': '',
    'a.spec.ts': source,
  });
  const threeRes = p3way.run(['--update-snapshots=all', '--update-source-method=3way']);
  assert.equal(threeRes.status, 0, threeRes.stdout + threeRes.stderr);
  assert.equal(existsSync(join(p3way.cwd, 'test-results/rebaselines.patch')), false);
  const updated = readFileSync(join(p3way.cwd, 'a.spec.ts'), 'utf8');
  assert.ok(updated.includes('<<<<<<< HEAD\n            - heading "world"\n=======\n            - heading "hello" [level=1]\n>>>>>>> SNAPSHOT'), updated);
});
