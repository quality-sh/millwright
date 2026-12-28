import fs from 'node:fs';
import https from 'node:https';
import { test, expect } from '@playwright/test';

async function upstream() {
  const cert = process.env.NODE_EXTRA_CA_CERTS;
  const server = https.createServer({
    cert: fs.readFileSync(cert), key: fs.readFileSync(cert + '.key'),
  }, (req, res) => {
    if (req.url === '/login') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<form method="post"><button>Login</button></form>');
      }
      if (req.headers.origin !== `https://${req.headers.host}`) {
        res.writeHead(403);
        return res.end();
      }
      res.writeHead(303, { Location: '/unread', 'Set-Cookie': 'reader=yes; Secure; HttpOnly; SameSite=Lax; Path=/' });
      return res.end();
    }
    if (req.url === '/unread') return res.end(req.headers.cookie);
    if (req.url.startsWith('/start/')) {
      res.writeHead(302, {
        Location: `https://${req.headers.host}/app`,
        'Set-Cookie': `slot=${req.url.slice(7)}; Domain=.localhost; Secure; Path=/`,
      });
      return res.end();
    }
    if (req.url === '/private.js') {
      res.writeHead(200, { 'Cache-Control': 'private, max-age=600', 'Content-Type': 'application/javascript' });
      return res.end(`window.owner=${JSON.stringify(req.headers.cookie)}`);
    }
    if (req.url === '/echo') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      // Preserve what the upstream saw through the proxy's text body rewrite.
      return res.end(Buffer.from(JSON.stringify(req.headers)).toString('base64'));
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<script src="/private.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  return `https://127.0.0.1:${server.address().port}`;
}

test.describe.configure({ mode: 'parallel' });
test.use({ baseURL: 'https://127.0.0.1' });
// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
// @provenance rule: rule_mw_packed_glob
test('packed HTTPS matches a completed login redirect against a leading glob', async ({ page }) => {
  const base = await (globalThis.__packedTLS ??= upstream());
  await page.goto(`${base}/login`);
  await page.click('button');
  expect(page.url()).toBe(`${base}/unread`);
  await expect(page.locator('body')).toHaveText('reader=yes');
  await page.waitForURL('**/unread', { timeout: 1500 });
});
// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_isolation
// @provenance rule: rule_mw_proxy_https_passthrough
for (let i = 0; i < 8; i++) {
  test(`packed HTTPS ${i}`, async ({ page, context }) => {
    expect(context.__bwPackedSession).toBeTruthy();
    const base = await (globalThis.__packedTLS ??= upstream());
    await page.goto(`${base}/start/${i}`);
    expect(page.url()).toBe(`${base}/app`);
    const state = await page.evaluate(async id => {
      const prior = localStorage.slot;
      localStorage.slot = id;
      const databases = await indexedDB.databases();
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('slot-' + id);
        request.onerror = reject;
        request.onsuccess = () => { request.result.close(); resolve(); };
      });
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl');
      const wasm = await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
      const echo = JSON.parse(atob(await (await fetch('/echo', { method: 'POST' })).text()));
      return { prior, databases, host: location.hostname, secure: isSecureContext,
        gl: !!gl, png: canvas.toDataURL().startsWith('data:image/png;base64,'),
        wasm: wasm instanceof WebAssembly.Module, echo };
    }, i);
    expect(state.host).toMatch(/^t\d+-o\d+\.localhost$/);
    expect(state.prior).toBeUndefined();
    expect(state).toMatchObject({ databases: [], secure: true, gl: true, wasm: true, png: true,
      echo: { host: new URL(base).host, origin: base, referer: `${base}/app`, cookie: `slot=${i}` } });
    await page.reload();
    expect(await page.evaluate(async () => [window.owner, document.cookie, localStorage.slot,
      (await indexedDB.databases()).map(db => db.name)])).toEqual([`slot=${i}`, `slot=${i}`, String(i), [`slot-${i}`]]);
  });
}
