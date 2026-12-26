import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

const require = createRequire(import.meta.url);

test('binary CDP preserves split headers, multiple replies, binary and UTF-16 strings', () => {
  const { encode, createReader } = require('./crdtp.cjs');
  const values = [
    { id: -9999, params: { a: [null, true, false, -2147483648, 3.25, 1e12, 'x\0Ω🏭', '\ud800'] } },
    { id: 2, data: 'x'.repeat(300000) },
  ];
  // Tag 22 byte string /wA=, encoded in Chrome's indefinite map envelope.
  const bytes = Buffer.concat([...values.map(encode), Buffer.from('d8185a0000000bbf6464617461d642ff00ff', 'hex')]);
  const messages = [];
  const feed = createReader(decode => messages.push(decode()));
  for (let i = 0; i < 10; i++) feed(bytes.subarray(i, i + 1));
  feed(bytes.subarray(10, 1000));
  feed(bytes.subarray(1000));
  assert.deepEqual(messages, [...values, { data: '/wA=' }]);
  assert.throws(() => feed(Buffer.alloc(7)), /envelope/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_render_input
// @provenance rule: rule_mw_render_capture
// @provenance rule: rule_mw_render_geometry
test('protocol experiment preserves frame actions, public previews, errors and screenshot pixels', async () => {
  const code = `
    const { chromium } = require('playwright');
    const { createHash } = require('node:crypto');
    (async () => {
      const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
      try {
        const context = await browser.newContext({ viewport: {width: 960, height: 540}, deviceScaleFactor: 2 });
        await context.addInitScript(() => window.initial = [innerWidth, innerHeight, devicePixelRatio]);
        const page = await context.newPage();
        await page.goto('data:text/html,<title>initial</title>');
        const initial = await page.evaluate(() => window.initial);
        await page.setViewportSize({width:701,height:433});
        const size = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
        await page.setContent('<button>A</button><button>B</button><iframe></iframe>');
        const frame = page.frames()[1];
        await frame.setContent('<button onclick="this.textContent=123">Ω</button>');
        const button = page.frameLocator('iframe').getByRole('button');
        await button.click();
        const text = await button.textContent();
        const handle = await button.elementHandle();
        const error = await page.locator('button').click().catch(e => e.message);
        await page.locator('button').first().click();
        const session = await page.context().newCDPSession(page);
        const result = await session.send('Runtime.evaluate', {expression:'[false, 2.5, "Ω"]',returnByValue:true});
        const png = await page.screenshot();
        console.log(JSON.stringify({ initial, size, text, preview: String(handle), error, value:result.result.value,
          image:createHash('sha256').update(png).digest('hex') }));
      } finally { await browser.close(); }
    })();`;
  const run = async experiment => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [...(experiment ? ['-r', require.resolve('./protocol-experiment.cjs')] : []), '-e', code],
      { cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: { ...process.env, CHROME_BIN: resolveChromiumExecutable(), BENCH_PIPE: 'cbor', BENCH_LOCATOR: '1', BENCH_WINDOW: '1' } });
    return JSON.parse(stdout);
  };
  const stock = await run(false);
  assert.deepEqual(stock.initial, [960,540,2]);
  assert.deepEqual(stock.size, [701,433,2]);
  assert.equal(stock.text, '123');
  assert.match(stock.preview, /button.*123/);
  assert.match(stock.error, /strict mode violation/);
  assert.deepEqual(await run(true), stock);
});
