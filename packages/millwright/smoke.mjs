import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
const cwd = mkdtempSync(join(tmpdir(), 'mw-pack-'));
const env = { ...process.env };
delete env.CHROME_BIN;
for (const key of Object.keys(env)) {
  if (/^(MW_|MILLWRIGHT_|NODE_PATH)/.test(key)) delete env[key];
}
env.PATH = env.PATH.split(delimiter).filter(dir => !existsSync(join(dir, 'millwright-sched'))).join(delimiter);
function run(...args) {
  return execFileSync('npx', ['--no-install', 'millwright', ...args], { cwd, env, encoding: 'utf8', timeout: 45000 });
}
try {
  const pack = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], { cwd: import.meta.dirname, encoding: 'utf8' }).trim().split('\n').at(-1);
  writeFileSync(join(cwd, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--omit=optional', '--no-audit', './' + pack, '@playwright/test@' + (process.env.PW_VERSION || '1.62.1')], { cwd, env, stdio: 'inherit' });
  writeFileSync(join(cwd, 'smoke.spec.ts'), `import {test,expect} from '@playwright/test';
    test('installed browser',async ({page})=>{await page.setContent('<b>ready</b>');await expect(page.locator('b')).toHaveText('ready')});`);
  assert.match(run('--help'), /millwright/);
  assert.match(run('test', '--reporter=list', '--', 'smoke.spec.ts'), /1 passed/);
  assert.match(run('test', '--worker-isolation', 'process', '--adaptive', '--no-lazy-paint', '--strict-isolation', '--no-asset-cache', '--pack-renderers', '--coordinator=http://localhost/prefix', '--reporter=list'), /1 passed/);
  assert.match(run('show-report', '--help'), /show-report/);
  const result = spawnSync('node', ['node_modules/millwright/bin/millwright.mjs', 'test', '--coordinator'], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /coordinator/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
  const platform = join(import.meta.dirname, `../../dist/npm/@millwright/sched-${process.platform}-${process.arch}`);
  if (existsSync(platform)) {
    const native = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], { cwd: platform, encoding: 'utf8' }).trim();
    execFileSync('npm', ['install', '--no-audit', './' + native], { cwd, env, stdio: 'inherit' });
    assert.match(run('test', '--adaptive', '--reporter=list'), /1 passed/);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
