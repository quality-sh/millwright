import http from 'node:http';
import { test, expect } from '@playwright/test';

// Verifies Bloodwright's Shared Read-Only Static Asset Cache (--asset-cache) + Warm Context Pool:
// 1. Public immutable static assets are fetched ONCE across multiple isolated BrowserContexts.
// 2. Private / Set-Cookie responses are NEVER cached and never leak across contexts.
// 3. Test-defined page.route() ALWAYS overrides the shared asset cache (LIFO precedence).

test('asset-cache: deduplicates public immutable JS, never caches private/Set-Cookie, yields to page.route', async ({ browser }) => {
  let publicHits = 0;
  let privateHits = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head>
        <script src="/static/app.bundle.js"></script>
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
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { sharedAssetCache } = await import('../../packages/bloodwright/src/assetCache.cjs');

    // Run 4 fresh ephemeral contexts sequentially (each with asset cache installed)
    for (let i = 1; i <= 4; i++) {
      const ctx = await browser.newContext();
      await sharedAssetCache.installOnContext(ctx);
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/`);
        expect(await page.evaluate(() => window.__PUBLIC_VER)).toBe('v1-cached');
        expect(await page.evaluate(() => window.__PRIVATE_HIT)).toBe(i);
        expect(await page.evaluate(() => document.cookie)).toBe(`visit=${i}`);
      } finally {
        await ctx.close();
      }
    }

    // Public immutable bundle fetched ONCE; private/Set-Cookie script fetched all 4 times
    expect(publicHits).toBe(1);
    expect(privateHits).toBe(4);

    // Control: user page.route() MUST override the cached asset
    const ctxOverride = await browser.newContext();
    await sharedAssetCache.installOnContext(ctxOverride);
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
