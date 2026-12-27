// The playground helper uses an absolute http://localhost:4000 URL. Forward
// bytes only: no local asset serving, redirects, response cache or retries.
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { tunnelOrigin } from './quick-tunnel.mjs';

export function relay(origin) {
  const transport = origin.protocol === 'https:' ? https : http;
  return http.createServer((req, res) => {
    const headers = { ...req.headers, host: origin.host };
    delete headers.connection;
    const upstream = transport.request(origin, { method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', error => res.destroy(error));
      reply.pipe(res);
    });
    upstream.on('error', error => res.destroy(error));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}

// Check the bytes Chromium actually receives through the relay, outside
// the timed runs. A successful GET of the tunnel root alone is insufficient.
export async function verifyBuild(local, build) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const page = await browser.newPage();
    const errors = [];
    const checks = [];
    const missing = new Set();
    page.on('pageerror', error => errors.push(error.stack || error.message));
    page.on('requestfailed', req => {
      // Chromium also reports ERR_ABORTED after a script's HTTP 404.
      if (!missing.has(req)) errors.push(`${req.url()} ${req.failure()?.errorText}`);
    });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== local.origin) return;
      if (response.status() === 404) missing.add(response.request());
      checks.push(compare(response, url.pathname).catch(error => `${url.pathname}: ${error.message}`));
    });
    async function compare(response, pathname) {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      const expected = await readFile(path.join(build, file)).catch(error => {
        if (error.code === 'ENOENT' && response.status() === 404 && pathname !== '/') return null;
        throw error;
      });
      if (!expected) {
        console.log(`[setup] ${pathname} absent from host build, HTTP 404`);
        return;
      }
      if (response.status() !== 200) return `${pathname} HTTP ${response.status()}`;
      const actual = await response.body();
      if (expected.equals(actual)) return;
      let at = 0;
      while (at < actual.length && actual[at] === expected[at]) at++;
      return `${pathname} HTTP ${response.status()} ${response.headers()['content-type']} ` +
        `expected ${expected.length} bytes, got ${actual.length}; first difference at byte ${at}: ` +
        JSON.stringify(actual.toString('utf8', at, at + 100));
    }
    const document = await page.goto(local.href);
    if (!document || document.url() !== local.href) errors.push(`Unexpected navigation to ${page.url()}`);
    const differences = (await Promise.all(checks)).filter(Boolean);
    if (differences.length || errors.length)
      throw Error(`Playground preflight failed:\n${[...differences, ...errors].join('\n')}`);
    return checks.length - missing.size;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = tunnelOrigin(process.env.TARGET_URL);
  const server = relay(origin);
  server.listen(4000, '127.0.0.1');
  await once(server, 'listening');
  try {
    const count = await verifyBuild(new URL('http://localhost:4000/'), '/tmp/target-app/packages/lexical-playground/build');
    console.log(`[setup] ${count} browser responses matched the host build`);
    const [command, ...args] = process.argv[2] === '--' ? process.argv.slice(3) : [process.execPath, ...process.argv.slice(2)];
    const child = spawn(command, args, { stdio: 'inherit' });
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
