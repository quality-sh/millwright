// Compare fresh pages within a single lease with fresh pages across real slot
// resets. Use the same immutable script and count V8 events, not cache files.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import '../packages/millwright/src/patchLoader.js';
import playwright from 'playwright';
import { V8CodeCachePool } from '../packages/millwright/src/v8CodeCachePool.js';
import { resolveChromiumExecutable } from '../packages/millwright/src/browserPool.mjs';

const loads = 7;
const script = Array.from({ length: 8500 }, (_, i) =>
  `function f${i}(a,b){let s=a+b+${i}; for(let k=0;k<5;k++)s=(s*33+k)%9991; return s;}\n`
).join('') + 'window.result = f123(1, 2);';
let requests = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/bundle.js') {
    ++requests;
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.end(script);
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<script ${req.url === '/module' ? 'type="module"' : ''} src="/bundle.js"></script>`);
  }
});

async function measure(kind, reset) {
  requests = 0;
  const pool = new V8CodeCachePool();
  const launch = { executablePath: resolveChromiumExecutable() };
  const acquire = () => pool.acquire(playwright, 'chromium', 0, launch, {}, false, false);
  try {
    const slot = await acquire();
    const browser = slot.context.browser();
    const cdp = await browser.newBrowserCDPSession();
    let deserializations = 0;
    let evaluations = 0;
    cdp.on('Tracing.dataCollected', ({ value }) => {
      for (const event of value) {
        if (event.ph !== 'X') continue;
        if (event.name === 'V8.CompileDeserialize') ++deserializations;
        if (event.name === (kind === 'module' ? 'v8.evaluateModule' : 'EvaluateScript')) ++evaluations;
      }
    });
    await cdp.send('Tracing.start', { categories: 'v8,v8.compile,disabled-by-default-v8.compile,devtools.timeline' });
    let expected;
    for (let i = 0; i < loads; i++) {
      if (i && reset) {
        await pool.release(slot);
        assert.ok(await acquire() === slot, 'The slot was retired, not reused');
      }
      const page = slot.context.__bwWarmPage ?? await slot.context.newPage();
      slot.context.__bwWarmPage = null;
      await page.goto(`http://127.0.0.1:${server.address().port}/${kind}`);
      const value = await page.evaluate(() => window.result);
      assert.equal(typeof value, 'number');
      expected ??= value;
      assert.equal(value, expected);
      if (!reset && i + 1 < loads) {
        slot.context.__bwWarmPage = await slot.context.newPage();
        await page.close();
      }
    }
    const complete = once(cdp, 'Tracing.tracingComplete');
    await cdp.send('Tracing.end');
    await complete;
    assert.equal(requests, 1);
    assert.ok(deserializations > 0, `No ${kind} bytecode consumed (reset=${reset})`);
    assert.ok(evaluations >= loads, 'No usable script trace');
    return { chromium: browser.version(), kind, reset, loads, requests, deserializations };
  } finally {
    await pool.closeAll();
  }
}

process.env.MILLWRIGHT_V8_CODE_CACHE = '1';
process.env.MILLWRIGHT_ASSET_CACHE = '0';
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  for (const kind of ['classic', 'module']) {
    for (const reset of [false, true])
      console.log(JSON.stringify(await measure(kind, reset)));
  }
} finally {
  server.close();
}
