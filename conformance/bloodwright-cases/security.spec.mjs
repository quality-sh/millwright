import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, expect, chromium } from '@playwright/test';

// Verifies Bloodwright's ratified Tier-1 security protections
// (res_adopt_security_hardening_tiers / req_security_hardening_tiers).

test('security-T1-03 & T1-06: launchServer hides wsPath on GET /json and blocks cross-port WS Origin', async () => {
  const server = await chromium.launchServer({
    host: '127.0.0.1',
    wsPath: '/super-secret-bloodwright-token',
    headless: true,
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  });
  try {
    const wsUrl = new URL(server.wsEndpoint());
    const port = Number(wsUrl.port);

    // T1-03: GET /json must NOT disclose wsEndpointPath
    const jsonBody = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/json' }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
    expect(jsonBody).not.toContain('super-secret-bloodwright-token');
    expect(jsonBody).not.toContain('wsEndpointPath');

    // T1-06: WebSocket upgrade from a different port on localhost (CSWSH) must be rejected with 403
    const statusCode = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: wsUrl.pathname,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Origin: `http://127.0.0.1:${port + 1}`,
        },
      });
      req.on('response', res => resolve(res.statusCode));
      req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
      req.on('error', reject);
      req.end();
    });
    expect(statusCode).toBe(403);
  } finally {
    await server.close();
  }
});

test('security-T1-18: worker artifacts directory has owner-only 0700 permissions', async ({}, testInfo) => {
  const artifactsDir = path.dirname(testInfo.outputPath('probe.txt'));
  // Ensure parent worker artifacts root exists (testInfo._outputDir is project outputDir; check its worker scratch sibling if present)
  // Actually testInfo.outputPath creates the test output dir; inspect worker scratch dir via artifactsDir pattern
  const outputRoot = testInfo.config.projects[0].outputDir;
  const entries = fs.readdirSync(outputRoot).filter(n => n.startsWith('.playwright-artifacts-'));
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    const mode = fs.statSync(path.join(outputRoot, entry)).mode & 0o777;
    expect(mode).toBe(0o700);
  }
});
