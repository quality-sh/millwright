import http from 'node:http';
import { test as base, expect, type Page } from '@playwright/test';

// Real-world TypeScript + Custom Page Object Model (POM) fixture + parallel test.use() isolation
// witness for Millwright single-isolate virtual workers.

class TenantAppPage {
  readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }
  async open(url: string) {
    await this.page.goto(url);
  }
  async readEcho(): Promise<{ tenant: string; width: number; height: number }> {
    return this.page.evaluate(() => ({
      tenant: document.getElementById('tenant')?.textContent || '',
      width: window.innerWidth,
      height: window.innerHeight,
    }));
  }
}

const test = base.extend<{ appPage: TenantAppPage }>({
  appPage: async ({ page }, use) => {
    await use(new TenantAppPage(page));
  },
});

async function startEchoServer() {
  const server = http.createServer((req, res) => {
    const tenant = String(req.headers['x-tenant'] || 'none');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><body><div id="tenant">${tenant}</div></body></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/` };
}

test.describe.configure({ mode: 'parallel' });

test.describe('tenant-alpha (640x480)', () => {
  test.use({
    viewport: { width: 640, height: 480 },
    extraHTTPHeaders: { 'x-tenant': 'alpha' },
    actionTimeout: 4500,
  });

  test('TS POM fixture receives isolated viewport, headers, and warm page', async ({ appPage }) => {
    const { server, url } = await startEchoServer();
    try {
      await appPage.open(url);
      // Overlap with sibling worker to prove zero _combinedContextOptions cross-talk
      await appPage.page.waitForTimeout(150);
      const echo = await appPage.readEcho();
      expect(echo).toEqual({ tenant: 'alpha', width: 640, height: 480 });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

test.describe('tenant-beta (1024x768)', () => {
  test.use({
    viewport: { width: 1024, height: 768 },
    extraHTTPHeaders: { 'x-tenant': 'beta' },
    actionTimeout: 9500,
  });

  test('TS POM fixture stays isolated from sibling tenant-alpha', async ({ appPage }) => {
    const { server, url } = await startEchoServer();
    try {
      await appPage.open(url);
      await appPage.page.waitForTimeout(150);
      const echo = await appPage.readEcho();
      expect(echo).toEqual({ tenant: 'beta', width: 1024, height: 768 });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_page_closure
async function verifyContextOnlyPageClosure(context: import('@playwright/test').BrowserContext) {
  // Body intentionally mentions `page` to ensure FixtureRunner dependency closure (not regex) is used
  expect(context.pages().length).toBe(0);
  const page = await context.newPage();
  await page.setContent('<h1>clean context</h1>');
  expect(context.pages().length).toBe(1);
}

test('context-only test never gets unexpected pre-warmed page even when body mentions page', async ({ context }) => verifyContextOnlyPageClosure(context));

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_chdir_guard
function verifyVirtualChdirGuard() {
  if (process.env.MILLWRIGHT_WORKER_ISOLATION === 'virtual') {
    expect(() => process.chdir('/tmp')).toThrow(/not supported in --worker-isolation=virtual/);
  }
}

test('process.chdir() fails loudly in virtual isolation instead of corrupting sibling CWD', async () => verifyVirtualChdirGuard());

// @provenance verification: examples
// @provenance rule: rule_mw_pool_launch_key
async function verifyLaunchOptionsSignature() {
  const { launchOptionsSignature } = await import('../../packages/millwright/src/asyncContext.cjs');
  const sigA = launchOptionsSignature({ headless: true, args: ['--foo'], tracesDir: '/tmp/w0', artifactsDir: '/tmp/a0' });
  const sigB = launchOptionsSignature({ headless: true, args: ['--foo'], tracesDir: '/tmp/w1', artifactsDir: '/tmp/a1' });
  const sigC = launchOptionsSignature({ headless: true, args: ['--bar'], tracesDir: '/tmp/w0', artifactsDir: '/tmp/a0' });
  expect(sigA).toBe(sigB);
  expect(sigA).not.toBe(sigC);
}

test('launchOptionsSignature distinguishes distinct launch options while ignoring per-worker dirs', async () => verifyLaunchOptionsSignature());
