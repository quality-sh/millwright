import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const env = { ...process.env, MW_REQUIRE_CBOR: '1', MW_LAZY_PAINT: '1' };
delete env.MW_NO_LAZY_PAINT;
delete env.CHROME_BIN;
const result = spawnSync(process.execPath, ['packages/millwright/bin/millwright.mjs', 'test', '-c',
  'conformance/playwright-millwright.config.mjs', 'grid.spec.js', '--reporter=list'], { env, encoding: 'utf8', timeout: 45000 });
console.log(result.stdout);
assert.equal(result.status, 0, result.stderr);
