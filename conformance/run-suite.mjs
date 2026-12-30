import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
const cwd = resolve(import.meta.dirname, '../packages/millwright-runner');
const env = { ...process.env, MW_CLI: resolve(cwd, '../millwright/bin/millwright.mjs') };
for (const args of [[], ['--additional']]) {
  execFileSync(process.execPath, ['test/conformance.mjs', ...args], { cwd, env, stdio: 'inherit' });
}
