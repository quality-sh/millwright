import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveMillwrightChromium() {
  if (process.env.MILLWRIGHT_CHROMIUM_BIN && fs.existsSync(process.env.MILLWRIGHT_CHROMIUM_BIN))
    return process.env.MILLWRIGHT_CHROMIUM_BIN;
  const cacheCandidate = path.join(os.homedir(), '.cache', 'millwright', 'chromium', 'millwright-headless-shell');
  if (fs.existsSync(cacheCandidate))
    return cacheCandidate;
  return undefined;
}

export function resolveChromiumExecutable(explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath))
    return explicitPath;
  if (process.env.MILLWRIGHT_LAZY_PAINT === '1' || process.env.MILLWRIGHT_SHARED_CODE_CACHE === '1') {
    const customBin = resolveMillwrightChromium();
    if (customBin)
      return customBin;
  }
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN))
    return process.env.CHROME_BIN;

  const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir);
    // Prefer chromium_headless_shell (lowest memory & fastest startup for headless CI), newest revision first
    const headlessShells = entries
      .filter(e => e.startsWith('chromium_headless_shell-'))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of headlessShells) {
      for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
        const candidate = path.join(cacheDir, dir, rel);
        if (fs.existsSync(candidate))
          return candidate;
      }
    }
    const fullChromiums = entries
      .filter(e => e.startsWith('chromium-'))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of fullChromiums) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(cacheDir, dir, rel);
        if (fs.existsSync(candidate))
          return candidate;
      }
    }
  }
  return undefined;
}

export class BrowserPool {
  constructor(chromium, options = {}) {
    this._chromium = chromium;
    this._rootCount = options.rootCount ?? 1;
    this._executablePath = resolveChromiumExecutable(options.executablePath);
    this._launchOptions = options.launchOptions ?? {};
    this._servers = [];
    this._endpoints = [];
  }

  async start() {
    if (this._rootCount <= 0)
      return [];
    const launches = Array.from({ length: this._rootCount }, async () => {
      // Tier-1 Security: bind strictly to 127.0.0.1 with 256-bit cryptographically random wsPath.
      // Spread caller launchOptions BEFORE security defaults so callers cannot override host/wsPath/headless.
      const wsPath = '/' + crypto.randomBytes(32).toString('hex');
      const server = await this._chromium.launchServer({
        ...this._launchOptions,
        host: '127.0.0.1',
        wsPath,
        headless: true,
        ...(this._executablePath ? { executablePath: this._executablePath } : {}),
      });
      return server;
    });
    this._servers = await Promise.all(launches);
    this._endpoints = this._servers.map(s => s.wsEndpoint());
    return this._endpoints;
  }

  endpoints() {
    return [...this._endpoints];
  }

  executablePath() {
    return this._executablePath;
  }

  async close() {
    const servers = this._servers;
    this._servers = [];
    this._endpoints = [];
    await Promise.all(servers.map(s => s.close().catch(() => {})));
  }
}
