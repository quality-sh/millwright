import http from 'node:http';
import { test, expect } from '@playwright/test';

// @provenance verification: examples
// @provenance rule: rule_mw_http_cache_isolation
// @provenance rule: rule_mw_proxy_static_assets
// @provenance rule: rule_mw_slot_eviction
test.describe.serial('HTTP cache isolation between tests', () => {
  let server, url, slot;
  let value = 'A';
  let requests = 0;
  let posts = 0;
  const validators = [];

  test.beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.method === 'POST') ++posts;
      if (req.url === '/conditional') {
        const tag = `"${value}"`;
        const validator = req.headers['if-none-match'];
        validators.push(validator);
        res.writeHead(validator === tag ? 304 : 200, {
          'Content-Type': 'text/html', 'Cache-Control': 'no-cache', ETag: tag,
        });
        res.end(value);
        return;
      }
      if (req.url === '/mutable.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=3600' });
        res.end(`window.currentValue = "${value}";`);
        return;
      }
      if (req.url === '/value') {
        ++requests;
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=3600' });
        res.end(value);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' });
      res.end('<!doctype html><title>Cache test</title>' + (slot ? '<script src="/mutable.js"></script>' : ''));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/`;
  });

  test.afterAll(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  test('a browser can cache A during one test', async ({ context, page }) => {
    slot = context.__bwV8Slot;
    if (process.env.MILLWRIGHT_V8_CODE_CACHE === '1')
      expect(slot).toBeTruthy();
    const response = await page.goto(url);
    expect(response.headers()['cache-control']).toBe('no-cache');
    for (let i = 0; i < 2; i++) {
      await page.goto(url + 'conditional');
      expect(await page.textContent('body')).toBe('A');
    }
    expect(validators).toEqual([undefined, '"A"']);
    await page.goto(url);
    if (slot) expect(await page.evaluate(() => window.currentValue)).toBe('A');
    expect(await page.evaluate(async () => (await fetch('/value')).text())).toBe('A');
    value = 'B';
    expect(await page.evaluate(async () => (await fetch('/value')).text())).toBe('A');
    expect(requests).toBe(1);
    if (slot) {
      await page.evaluate(() => {
        window.fetch = () => { throw new Error('reset used application fetch'); };
        window.addEventListener('pagehide', () => localStorage.setItem('late', 'A'));
      });
    }
  });

  test('the next test must fetch B at the same URL', async ({ context, page }) => {
    if (slot)
      expect(context.__bwV8Slot === slot).toBe(true);
    await page.goto(url);
    if (slot) {
      expect(await page.evaluate(() => window.currentValue)).toBe('B');
      expect(await page.evaluate(() => localStorage.getItem('late'))).toBeNull();
    }
    expect(posts).toBe(0);
    expect(await page.evaluate(async () => (await fetch('/value')).text())).toBe('B');
    expect(requests).toBe(2);
    await page.goto(url + 'conditional');
    expect(await page.textContent('body')).toBe('B');
    expect(validators).toEqual([undefined, '"A"', undefined]);
    expect(posts).toBe(0);
  });
});
