// Run explicitly with node conformance/autotuner-chromium.mjs on a quiet runner.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { formatProfileReport } from '../packages/millwright/src/workloadProfiler.js';

// @provenance verifies: rule_mw_autotune
const bin = path.resolve(import.meta.dirname, '../packages/millwright/bin/millwright.mjs');
const cwd = fs.mkdtempSync(path.join(import.meta.dirname, 'tune-'));
const moduleText = Array.from({length: 5000}, (_, i) => `export function f${i}(x){return x+${i}}`).join('\n');
const server = http.createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, {'Content-Type':'text/html'});
    return res.end('<main></main><script type="module" crossorigin src="/assets/app-12345678.js"></script>');
  }
  res.writeHead(200, {'Content-Type':'text/javascript', 'Cache-Control':'public, max-age=600, immutable'});
  res.end(`${moduleText}\ndocument.querySelector('main').textContent=f42(1)`);
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(path.join(cwd, 'playwright.config.mjs'), `export default {
    fullyParallel:true, use:{baseURL:'http://127.0.0.1:${server.address().port}'}
  }`);
  for (const cdp of [false, true]) {
    fs.writeFileSync(path.join(cwd, 'spa.spec.mjs'), `
      import { test, expect } from '@playwright/test';
      for (let i=0; i<16; i++) test('dashboard '+i, async ({ page, context }) => {
        ${cdp ? 'if (!i) await (await context.newCDPSession(page)).detach();' : ''}
        await page.goto('/');
        await expect(page.locator('main')).toHaveText('43');
      });
    `);
    const {stdout} = await promisify(execFile)(process.execPath, [bin, 'profile', '--autotune',
      '--sample-tests=12', '--sample-workers=4', '--json', '--write-config'], {cwd});
    const report = JSON.parse(stdout);
    console.log(formatProfileReport(report));
    const packed = report.candidates.find(c => c.name === 'packed-v8cc');
    if (cdp) assert.match(packed.disqualified, /1\/12.*newCDPSession/);
    else assert.equal(packed.disqualified, null);
    const passing = report.candidates.filter(c => !c.disqualified);
    assert.equal(report.winner, passing.sort((a,b) => b.testsPerMin - a.testsPerMin)[0].name);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'millwright.config.json'))), report.recommendedConfig);
  }
} finally {
  server.close();
  fs.rmSync(cwd, {recursive:true, force:true});
}
