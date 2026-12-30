// Configuration parity probe for the pinned Playwright 1.62.1 client.
// No application server, traffic or workload timing.
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const runner = resolve(process.argv[2], 'packages/millwright-runner');
const scratch = mkdtempSync(join(tmpdir(), 'mw-parity-'));
try {
  symlinkSync(join(runner, 'node_modules'), join(scratch, 'node_modules'), 'dir');
  writeFileSync(join(scratch, 'timeouts.spec.cjs'), `
    const { test } = require('@playwright/test');
    const { appendFileSync } = require('node:fs');
    for (const [label, options] of Object.entries({
      defaults: {}, actionOnly: { actionTimeout: 7000 },
      explicit: { actionTimeout: 7000, navigationTimeout: 11000 },
    })) {
      test.describe(label, () => {
        test.use(options);
        test('effective timeout', async ({ page }, info) => {
          const settings = page._timeoutSettings;
          const row = { label, test: info.timeout, action: settings.timeout({}).timeout,
            navigation: settings.navigationTimeout({}).timeout };
          appendFileSync('timeouts.jsonl', JSON.stringify(row) + '\\n');
        });
      });
    }
  `);
  const result = {};
  for (const [name, cli] of Object.entries({
    stock: ['node_modules/@playwright/test/cli.js', 'test'],
    millwright: [join(runner, 'src/runner.ts')],
    millwrightExplicitZeros: [join(runner, 'src/runner.ts')],
  })) {
    const use = name === 'millwrightExplicitZeros' ? { actionTimeout: 0, navigationTimeout: 0 } : {};
    writeFileSync(join(scratch, 'playwright.config.cjs'),
      `module.exports = { timeout: 90000, use: ${JSON.stringify(use)} };\n`);
    const log = join(scratch, 'timeouts.jsonl');
    rmSync(log, { force: true });
    execFileSync(process.execPath, [...cli, '--workers=1', '--reporter=list'], {
      cwd: scratch, stdio: ['ignore', 2, 2], timeout: 60000,
    });
    result[name] = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (result[name].length !== 3) throw Error('Incomplete probe');
  }
  console.log(JSON.stringify(result, null, 2));
  assert.deepEqual(result.millwrightExplicitZeros, result.stock);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
