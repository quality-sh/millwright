import type { BrowserType, LaunchOptions, BrowserServer } from 'playwright';
import type { BrowserPoolOptions } from './types/contracts.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function v8Flags(arm: string) {
  switch (arm) {
    case 'st-bs-notf':
      return '--single-threaded --battery-saver-mode --no-turbofan';
    case 'v8-optin':
      return '--disable-optimizing-compilers --single-threaded --min-semi-space-size=8 --max-semi-space-size=16';
    case 'v8-safe':
    case 'chromium-combo':
      return '--single-threaded --battery-saver-mode';
    default:
      return '';
  }
}
// @provenance rule: rule_mw_mega_stack
export function experimentArgs(args: string[], arm: string) {
  const lifecycle = ['page-lifecycle', 'chromium-combo', 'st-bs-notf'].includes(arm);
  const v8 = v8Flags(arm);
  const js = [v8];
  const features = new Set([
    'BackForwardCache',
    'AcceptCHFrame',
    'AutofillServerCommunication',
    'InterestFeedContentSuggestions',
    'CalculateNativeWinOcclusion',
    'DeclarativePerformanceObserver',
    'DIPS',
    'AudioServiceOutOfProcess',
    'SpeculationRules',
  ]);
  const merged = [];
  for (const arg of args) {
    if (v8 && arg.startsWith('--js-flags=')) {
      js.push(arg.slice('--js-flags='.length));
    } else if (lifecycle && arg.startsWith('--disable-features=')) {
      arg
        .slice('--disable-features='.length)
        .split(',')
        .forEach((f) => features.add(f));
    } else {
      merged.push(arg);
    }
  }
  if (v8) {
    merged.push(`--js-flags=${js.join(' ')}`);
  }
  if (lifecycle) {
    merged.push(`--disable-features=${[...features].join(',')}`);
    for (const flag of ['--disable-smooth-scrolling', '--disable-domain-reliability']) {
      if (!merged.includes(flag)) {
        merged.push(flag);
      }
    }
  }
  return merged;
}

export function resolveChromiumExecutable(explicitPath?: string) {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }

  return cachedChromium();
}
function cachedChromium() {
  const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir);
    const headlessShells = entries
      .filter((e) => e.startsWith('chromium_headless_shell-'))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of headlessShells) {
      for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
        const candidate = path.join(cacheDir, dir, rel);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
    const fullChromiums = entries
      .filter((e) => e.startsWith('chromium-'))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of fullChromiums) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(cacheDir, dir, rel);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

export class BrowserPool {
  readonly _chromium: BrowserType;
  readonly _rootCount: number;
  readonly _executablePath: string | undefined;
  readonly _launchOptions: LaunchOptions;
  _servers: BrowserServer[];
  _endpoints: string[];
  constructor(chromium: BrowserType, options: BrowserPoolOptions = {}) {
    this._chromium = chromium;
    this._rootCount = options.rootCount ?? 1;
    this._executablePath = resolveChromiumExecutable(options.executablePath);
    this._launchOptions = options.launchOptions ?? {};
    this._servers = [];
    this._endpoints = [];
  }

  async start() {
    if (this._rootCount <= 0) {
      return [];
    }
    const launches = Array.from({ length: this._rootCount }, async () => {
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
    const results = await Promise.allSettled(launches);
    this._servers = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    try {
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) {
        throw failure.reason;
      }
      this._endpoints = this._servers.map((s) => s.wsEndpoint());
    } catch (error) {
      await this.close();
      throw error;
    }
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
    await Promise.all(servers.map((s) => s.close().catch(() => {})));
  }
}
