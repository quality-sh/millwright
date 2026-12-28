import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// @provenance verification: examples
// @provenance rule: rule_mw_compiled_modules
export function verifyNoEmitOnError(t) {
  const cwd = mkdtempSync(path.join(import.meta.dirname, 'compile-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({
    extends: '../../packages/millwright/tsconfig.json',
    compilerOptions: { rootDir: '.', outDir: 'dist' },
    include: ['invalid.ts'],
  }));
  writeFileSync(path.join(cwd, 'invalid.ts'), 'export const value: number = "invalid";');
  const result = spawnSync(process.execPath, ['../../node_modules/typescript/bin/tsc'], { cwd, encoding: 'utf8' });
  assert.match(result.stdout, /TS2322/);
  assert.equal(result.status, 1);
  assert.equal(existsSync(path.join(cwd, 'dist/invalid.js')), false);
}
