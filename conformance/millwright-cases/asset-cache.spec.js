import http from 'node:http';
import net from 'node:net';
import { test, expect } from '@playwright/test';

// Verifies Millwright's Strict RFC-9111 Loopback HTTP Asset Proxy (--asset-cache):
// 1. Public `Cache-Control: public, max-age=31536000, immutable` static assets are fetched ONCE
//    across multiple isolated BrowserContexts (zero-base64 loopback HTTP, not CDP route.fulfill).
// 2. Unmarked `.js` responses with NO Cache-Control header are NEVER cached (RFC-9111 strictness).
// 3. `Cache-Control: private, no-store` / `Set-Cookie` responses are NEVER cached and never leak cookies.
// 4. Test-defined `page.route()` ALWAYS overrides the loopback proxy (CDP Fetch runs before proxy).
// 5. `POST` API requests pass straight through with request body and cookies intact.

// @provenance verification: examples
// @provenance rule: rule_mw_proxy_route_precedence
test('asset-cache: strict RFC-9111 loopback HTTP proxy deduplicates immutable assets without breaking isolation', async ({ browser }) => {
  let publicHits = 0;
  let unmarkedHits = 0;
  let privateHits = 0;
  let apiPosts = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head>
        <script src="/static/app.bundle.js"></script>
        <script src="/static/unmarked.js"></script>
        <script src="/static/private.js"></script>
      </head><body><div id="out"></div></body></html>`);
      return;
    }
    if (req.url === '/static/app.bundle.js') {
      publicHits++;
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(`window.__PUBLIC_VER = "v1-cached";`);
      return;
    }
    if (req.url === '/static/unmarked.js') {
      unmarkedHits++;
      // Intentionally NO Cache-Control header — strict RFC-9111 proxy must NOT cache this!
      res.writeHead(200, {
        'content-type': 'application/javascript',
      });
      res.end(`window.__UNMARKED_HIT = ${unmarkedHits};`);
      return;
    }
    if (req.url === '/static/private.js') {
      privateHits++;
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'private, no-store',
        'set-cookie': `visit=${privateHits}; Path=/`,
      });
      res.end(`window.__PRIVATE_HIT = ${privateHits};`);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/echo') {
      apiPosts++;
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          cookie: req.headers.cookie || '',
          body: JSON.parse(body || '{}'),
          postSeq: apiPosts,
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Run 4 fresh ephemeral contexts sequentially (loopback proxy is wired at browser launch)
    for (let i = 1; i <= 4; i++) {
      const ctx = await browser.newContext();
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/`);
        expect(await page.evaluate(() => window.__PUBLIC_VER)).toBe('v1-cached');
        expect(await page.evaluate(() => window.__UNMARKED_HIT)).toBe(i);
        expect(await page.evaluate(() => window.__PRIVATE_HIT)).toBe(i);
        expect(await page.evaluate(() => document.cookie)).toBe(`visit=${i}`);

        // Verify POST /api/echo streams straight through with cookies & JSON body intact
        const echoed = await page.evaluate(async (idx) => {
          const r = await fetch('/api/echo', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ step: idx }),
          });
          return r.json();
        }, i);
        expect(echoed).toEqual({
          cookie: `visit=${i}`,
          body: { step: i },
          postSeq: i,
        });
      } finally {
        await ctx.close();
      }
    }

    // Public immutable bundle fetched ONCE; unmarked & private scripts fetched all 4 times
    expect(publicHits).toBe(1);
    expect(unmarkedHits).toBe(4);
    expect(privateHits).toBe(4);
    expect(apiPosts).toBe(4);

    // Control: user page.route() MUST override the loopback proxy
    const ctxOverride = await browser.newContext();
    try {
      const page = await ctxOverride.newPage();
      await page.route('**/static/app.bundle.js', r => r.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: 'window.__PUBLIC_VER = "user-override";',
      }));
      await page.goto(`${base}/`);
      expect(await page.evaluate(() => window.__PUBLIC_VER)).toBe('user-override');
    } finally {
      await ctxOverride.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_proxy_rfc9111_cacheability
// @provenance rule: rule_mw_proxy_static_assets
async function verifyRfc9111PolicyGuards() {
  const { isEligibleRequest, isCacheableResponse } = await import('../../packages/millwright/src/assetCache.js');

  // Request guards
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', {})).toBe(true);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { 'sec-fetch-dest': 'empty' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/value', {})).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/value', { 'sec-fetch-dest': 'document' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/resource', { 'sec-fetch-dest': 'script' })).toBe(true);
  expect(isEligibleRequest('POST', 'http://127.0.0.1:3000/app.js', {})).toBe(false);
  expect(isEligibleRequest('GET', 'https://example.com/app.js', {})).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { authorization: 'Bearer tok' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { range: 'bytes=0-100' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { 'if-none-match': '"v1"' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { 'cache-control': 'no-cache' })).toBe(false);
  expect(isEligibleRequest('GET', 'http://127.0.0.1:3000/app.js', { 'cache-control': 'max-age=0' })).toBe(false);

  // Response guards
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=31536000, immutable' }, {})).toBe(true);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=31536000, immutable' }, { cookie: 'sid=1' })).toBe(true);
  expect(isCacheableResponse(200, { 'cache-control': 'max-age=600' }, {})).toBe(true);
  expect(isCacheableResponse(200, { 'cache-control': 'max-age=600' }, { cookie: 'sid=1' })).toBe(false); // cookie requires public/immutable
  expect(isCacheableResponse(200, {}, {})).toBe(false); // unmarked response NEVER cached
  expect(isCacheableResponse(200, { 'cache-control': 'private, max-age=3600' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600, must-revalidate' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=0' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', 'set-cookie': 'a=1' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', vary: 'Cookie' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', vary: '*' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', vary: 'Accept-Encoding' }, {})).toBe(true);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': 'http://a.test' }, { origin: 'http://a.test' })).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': 'http://a.test' }, {})).toBe(false);
  expect(isCacheableResponse(200, { 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' }, { origin: 'http://a.test' })).toBe(true);
  expect(isCacheableResponse(302, { 'cache-control': 'public, max-age=3600' }, {})).toBe(false);
}

test('asset-cache: RFC-9111 policy evaluator rejects unsafe cache combinations', async () => verifyRfc9111PolicyGuards());

// @provenance verification: examples
// @provenance rule: rule_mw_proxy_loopback_bind
// @provenance rule: rule_mw_proxy_https_passthrough
async function verifyProxyLoopbackBindAndConnectTunnel() {
  const { SharedAssetProxy } = await import('../../packages/millwright/src/assetCache.js');
  const proxy = new SharedAssetProxy();
  const echoTcp = net.createServer((sock) => {
    sock.once('data', (buf) => {
      sock.end(Buffer.concat([Buffer.from('RAW-TLS-PASSTHROUGH:'), buf]));
    });
  });
  await new Promise(resolve => echoTcp.listen(0, '127.0.0.1', resolve));
  const echoPort = echoTcp.address().port;

  try {
    const proxyUrl = await proxy.ensureStarted();
    const parsed = new URL(proxyUrl);
    expect(parsed.hostname).toBe('127.0.0.1');

    // 1. Self-loop request targeting proxy's own port MUST return HTTP 400
    const selfRes = await fetch(proxyUrl);
    expect(selfRes.status).toBe(400);

    // 2. HTTPS CONNECT MUST tunnel raw bytes untouched over TCP
    const tunneled = await new Promise((resolve, reject) => {
      const sock = net.connect(Number(parsed.port), '127.0.0.1', () => {
        sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      let acc = '';
      let established = false;
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (!established && acc.includes('\r\n\r\n')) {
          established = true;
          const idx = acc.indexOf('\r\n\r\n');
          const header = acc.slice(0, idx);
          if (!header.includes('200 Connection Established')) {
            reject(new Error(`Unexpected CONNECT response: ${header}`));
            return;
          }
          acc = acc.slice(idx + 4);
          sock.write('CLIENT_HELLO');
        }
      });
      sock.on('end', () => resolve(acc));
      sock.on('error', reject);
    });
    expect(tunneled).toBe('RAW-TLS-PASSTHROUGH:CLIENT_HELLO');
  } finally {
    await proxy.close();
    await new Promise(resolve => echoTcp.close(resolve));
  }
}

test('asset-cache: proxy binds strictly to 127.0.0.1, blocks self-loop, and tunnels CONNECT raw TCP', async () => verifyProxyLoopbackBindAndConnectTunnel());
