import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';

// Verifies:
// 1. Declarative millwright.config.* loading, validation, and strict precedence (defaults < config < env < CLI).
// 2. Explicit packRenderers.originMode: "rewrite" (strict Host allowlist + JSON body rewrite with ZERO 403 retries).
// 3. Safe host-dependent asset cache keying in default "passthrough" mode (hostInvariantAssets: false).
// 4. Declarative packRenderers.isolateTests fallback to native isolated BrowserContext alongside packed sibling tests.

async function getStrictRewriteServer() {
  if (!globalThis.__MW_CONTRACT_STRICT_SRV__) {
    globalThis.__MW_CONTRACT_STRICT_SRV__ = (async () => {
      let port = 0;
      let rejectedCount = 0;
      const srv = http.createServer((req, res) => {
        const expectedHost = `127.0.0.1:${port}`;
        if (req.headers.host !== expectedHost) {
          rejectedCount++;
          res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end(`Invalid Host: ${req.headers.host}`);
          return;
        }
        const u = new URL(req.url, `http://${expectedHost}`);
        if (u.pathname === '/api/next') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ redirectTo: `http://${expectedHost}/landed` }));
          return;
        }
        if (u.pathname === '/landed') {
          res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
          res.end('<!doctype html><html><body><div id="landed">strict-ok</div></body></html>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><body><button id="go">Go</button><script>
          document.getElementById('go').addEventListener('click', async () => {
            const data = await (await fetch('/api/next')).json();
            window.location.href = data.redirectTo;
          });
        </script></body></html>`);
      });
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      srv.unref();
      port = srv.address().port;
      return { srv, port, baseUrl: `http://127.0.0.1:${port}`, getRejectedCount: () => rejectedCount };
    })();
  }
  return await globalThis.__MW_CONTRACT_STRICT_SRV__;
}

// @provenance verification: examples
// @provenance rule: rule_mw_config_file_precedence
test('config-precedence: defaults < millwright.config.json < env < CLI and invalid config fails fast', async () => {
  const { resolveMillwrightOptions } = await import('../../packages/millwright/src/configLoader.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-cfg-test-'));
  try {
    const cfgPath = path.join(tmpDir, 'millwright.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      lazyPaint: true,
      assetCache: true,
      packRenderers: {
        enabled: true,
        rendererLimit: 3,
        originMode: 'rewrite',
        hostInvariantAssets: false,
        isolateTests: ['**/passkeys*'],
      },
    }));

    // 1. Config file supplies defaults
    const fromFile = await resolveMillwrightOptions(['test'], {}, tmpDir);
    expect(fromFile.lazyPaint).toBe(true);
    expect(fromFile.assetCache).toBe(true);
    expect(fromFile.packRenderers).toBe(true);
    expect(fromFile.rendererLimit).toBe('3');
    expect(fromFile.packOriginMode).toBe('rewrite');
    expect(fromFile.packConfig.isolateTests).toEqual(['**/passkeys*']);

    // 2. Env overrides config file
    const fromEnv = await resolveMillwrightOptions(
      ['test'],
      { MILLWRIGHT_PACK_ORIGIN_MODE: 'passthrough', MILLWRIGHT_LAZY_PAINT: '0' },
      tmpDir,
    );
    expect(fromEnv.packOriginMode).toBe('passthrough');
    expect(fromEnv.lazyPaint).toBe(false);

    // 3. Explicit CLI flags override both config file and env
    const fromCli = await resolveMillwrightOptions(
      ['--pack-origin-mode=rewrite', '--no-asset-cache', '--renderer-limit=2', 'test'],
      { MILLWRIGHT_PACK_ORIGIN_MODE: 'passthrough', MILLWRIGHT_ASSET_CACHE: '1' },
      tmpDir,
    );
    expect(fromCli.packOriginMode).toBe('rewrite');
    expect(fromCli.assetCache).toBe(false);
    expect(fromCli.rendererLimit).toBe('2');

    // 4. Unknown keys and invalid originMode fail fast
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, JSON.stringify({ unknownFlag: true }));
    await expect(resolveMillwrightOptions(['--millwright-config', badPath], {}, tmpDir))
      .rejects.toThrow(/Unknown config key "unknownFlag"/);

    const badModePath = path.join(tmpDir, 'bad-mode.json');
    fs.writeFileSync(badModePath, JSON.stringify({ packRenderers: { originMode: 'magic' } }));
    await expect(resolveMillwrightOptions(['--millwright-config', badModePath], {}, tmpDir))
      .rejects.toThrow(/Invalid packRenderers\.originMode="magic"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// @provenance verification: examples
// @provenance rule: rule_mw_pack_renderers_origin_routing
test('explicit-rewrite-mode: strict Host server + JSON body URLs work with zero 403 retries', async ({ context, page }) => {
  const { baseUrl, getRejectedCount } = await getStrictRewriteServer();
  expect(context.__bwPackedSession).toBeTruthy();

  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.click('#go');
  await expect(page).toHaveURL(`${baseUrl}/landed`);
  await expect(page.locator('#landed')).toHaveText('strict-ok');
  // Explicit originMode="rewrite" sends real Host from request #1 — zero 403 rejections!
  expect(getRejectedCount()).toBe(0);
});

test('native-isolated-passkey: isolateTests pattern runs in real native BrowserContext without packing', async ({ context, page }) => {
  // Configured via isolateTests: ["native-isolated-passkey"] in run-suite's millwright.config.json
  expect(context.__bwPackedSession).toBeUndefined();
  const { baseUrl, port } = await getStrictRewriteServer();
  await page.goto(`${baseUrl}/landed`, { waitUntil: 'load' });
  expect(page.url()).toBe(`http://127.0.0.1:${port}/landed`);
  await expect(page.locator('#landed')).toHaveText('strict-ok');
});

test('passthrough-host-dependent-asset-cache: slot-scoped cache prevents host bleed without Vary: Host', async () => {
  const { SharedAssetProxy } = await import('../../packages/millwright/src/assetCache.js');
  const proxy = new SharedAssetProxy();
  proxy.configurePackRouter({ originMode: 'passthrough', hostInvariantAssets: false, origins: {} });
  const proxyUrl = await proxy.ensureStarted();
  const proxyParsed = new URL(proxyUrl);

  // Server returns a public cacheable JS asset embedding req.headers.host WITHOUT Vary: Host
  const srv = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(`host=${req.headers.host}`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    proxy.registerSyntheticOrigin(`t1-o0.localhost:${port}`, `127.0.0.1:${port}`);
    proxy.registerSyntheticOrigin(`t2-o0.localhost:${port}`, `127.0.0.1:${port}`);

    const fetchViaProxy = (synHost) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: proxyParsed.hostname,
        port: Number(proxyParsed.port),
        method: 'GET',
        path: `http://${synHost}/host-bundle.js`,
        headers: { Host: synHost },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.end();
    });

    const body1 = await fetchViaProxy(`t1-o0.localhost:${port}`);
    const body2 = await fetchViaProxy(`t2-o0.localhost:${port}`);
    expect(body1).toBe(`host=t1-o0.localhost:${port}`);
    expect(body2).toBe(`host=t2-o0.localhost:${port}`);
  } finally {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    await proxy.close();
  }
});
