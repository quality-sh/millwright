import fs from 'node:fs';
import os from 'node:os';
import type * as Playwright from 'playwright';
import type { Browser, BrowserContextOptions, LaunchOptions } from 'playwright';
import type { PlaywrightWorkerOptions, PlaywrightTestOptions } from '@playwright/test';
import type { Flights, PackedProfile, WorkerStore } from './types/contracts.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sharedAssetProxy } from './assetCache.js';

export type ProjectUse = Partial<PlaywrightWorkerOptions & PlaywrightTestOptions>;
interface RunnerConfig {
  config: { workers: number };
  projects: { id: string; project: { use: ProjectUse } }[];
}

const workerStorage = new AsyncLocalStorage<WorkerStore>();
const packedProfiles = new WeakMap<Browser, PackedProfile>();

class VirtualWorkerExitError extends Error {
  readonly isMillwrightVirtualExit = true;
  constructor(readonly exitCode: number | string) {
    super(`Virtual worker exited with code ${exitCode}`);
    this.name = 'VirtualWorkerExitError';
  }
}

const IGNORED_LAUNCH_SIG_KEYS = new Set([
  'tracesDir',
  'artifactsDir',
  'handleSIGINT',
  'handleSIGTERM',
  'handleSIGHUP',
]);

export function contextSignature(options: BrowserContextOptions) {
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(options).sort()) {
    const v: unknown = Reflect.get(options, k);
    if (v === undefined) {
      continue;
    }
    if (typeof v === 'function') {
      return null;
    }
    clean[k] = v;
  }
  try {
    return JSON.stringify(clean);
  } catch {
    return null;
  }
}

function stableNormalize(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    const v: unknown = Reflect.get(value, k);
    if (v === undefined || typeof v === 'function') {
      continue;
    }
    out[k] = stableNormalize(v);
  }
  return out;
}

// @provenance rule: rule_mw_pool_launch_key
function launchOptionsSignature(launchOptions: LaunchOptions) {
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(launchOptions).sort()) {
    if (IGNORED_LAUNCH_SIG_KEYS.has(k)) {
      continue;
    }
    const v: unknown = Reflect.get(launchOptions, k);
    if (v === undefined || typeof v === 'function') {
      continue;
    }
    clean[k] = stableNormalize(v);
  }
  if (!('headless' in clean)) {
    clean.headless = true;
  }
  return JSON.stringify(clean);
}

// @provenance rule: rule_mw_proxy_route_precedence
async function applyAssetProxyLaunchOption(effectiveOpts: LaunchOptions) {
  if (
    (process.env.MILLWRIGHT_ASSET_CACHE === '1' || process.env.MILLWRIGHT_PACK_RENDERERS === '1') &&
    !effectiveOpts.proxy
  ) {
    const proxyUrl = process.env.MILLWRIGHT_SHARED_PROXY_URL || (await sharedAssetProxy.ensureStarted());
    effectiveOpts.proxy = { server: proxyUrl };
    const pin = process.env.MILLWRIGHT_SHARED_PROXY_URL
      ? process.env.MILLWRIGHT_SHARED_PROXY_PIN
      : sharedAssetProxy.launchPin();
    if (pin) {
      effectiveOpts.args = [...(effectiveOpts.args || []), `--ignore-certificate-errors-spki-list=${pin}`];
    }
  }
}

// @provenance rule: rule_mw_fast_headless_media_parity
function applyFastHeadlessLaunchArgs(effectiveOpts: LaunchOptions) {
  if (process.env.MILLWRIGHT_FAST_HEADLESS !== '1') {
    return;
  }
  const existingArgs = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
  const mergedBlink =
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false';
  const filteredArgs = existingArgs.filter((a) => !String(a).startsWith('--blink-settings='));
  filteredArgs.push(mergedBlink);
  effectiveOpts.args = filteredArgs;
  const existingIgnore = Array.isArray(effectiveOpts.ignoreDefaultArgs)
    ? [...effectiveOpts.ignoreDefaultArgs]
    : [];
  if (effectiveOpts.ignoreDefaultArgs !== true) {
    const defaultBlink =
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';
    if (!existingIgnore.includes(defaultBlink)) {
      existingIgnore.push(defaultBlink);
    }
    effectiveOpts.ignoreDefaultArgs = existingIgnore;
  }
}

function applyPackedArgs(effectiveOpts: LaunchOptions) {
  if (process.env.MILLWRIGHT_PACK_RENDERERS === '1') {
    const args = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
    if (!args.includes('--disable-site-isolation-trials')) {
      args.push('--disable-site-isolation-trials');
    }
    const limit = Math.max(
      1,
      Number(process.env.MILLWRIGHT_RENDERER_LIMIT || (os.availableParallelism() >= 4 ? 8 : 4)),
    );
    const filtered = args.filter((a) => !String(a).startsWith('--renderer-process-limit='));
    filtered.push(`--renderer-process-limit=${limit}`);
    if (process.env.MILLWRIGHT_PACK_V8CC === '1') {
      const disabled = ['SplitCodeCacheByNetworkIsolationKey', 'BackgroundResourceFetch'];
      if (process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1') {
        disabled.push('SplitCacheByNetworkIsolationKey');
        filtered.push('--enable-features=UsePersistentCacheForCodeCache', '--v8-cache-options=code');
      }
      filtered.push(`--disable-features=${disabled.join(',')}`);
    }
    effectiveOpts.args = filtered;
  }
}
// @provenance rule: rule_mw_packed_budget
async function applyMillwrightChromiumLaunchOptions(launchOptions: LaunchOptions): Promise<LaunchOptions> {
  const effectiveOpts = { ...launchOptions };
  await applyAssetProxyLaunchOption(effectiveOpts);
  applyPackedArgs(effectiveOpts);
  applyFastHeadlessLaunchArgs(effectiveOpts);

  if (process.env.MILLWRIGHT_LAZY_PAINT === '1' && effectiveOpts.headless !== false) {
    const args = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
    if (!args.includes('--enable-begin-frame-control')) {
      args.push('--enable-begin-frame-control');
    }
    if (!args.includes('--run-all-compositor-stages-before-draw')) {
      args.push('--run-all-compositor-stages-before-draw');
    }
    if (!args.includes('--disable-threaded-animation')) {
      args.push('--disable-threaded-animation');
    }
    effectiveOpts.args = args;
  }
  if (!effectiveOpts.executablePath && process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    effectiveOpts.executablePath = process.env.CHROME_BIN;
  }
  return effectiveOpts;
}

function prewarmOptions(use: ProjectUse) {
  const options = { handleSIGINT: false, ...use.launchOptions };
  options.headless = use.headless ?? options.headless ?? true;
  options.channel = use.channel ?? options.channel;
  return options;
}

class SharedBrowserPool {
  private readonly _browsers: Flights<string, Browser> = new Map();
  private readonly _onDisconnectCallbacks = new Set<(browser: Browser) => void>();

  onDisconnect(cb: (browser: Browser) => void) {
    this._onDisconnectCallbacks.add(cb);
  }

  async prewarm(config: RunnerConfig, groups: { projectId: string }[]) {
    const roots = Math.min(
      Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS),
      config.config.workers,
      groups.length,
    );
    if (!(roots > 0) || !groups.every((g) => g.projectId === groups[0].projectId)) {
      return;
    }
    const use = config.projects.find((p) => p.id === groups[0].projectId)?.project.use;
    if (!use || (use.browserName ?? 'chromium') !== 'chromium' || use.connectOptions) {
      return;
    }
    const options = prewarmOptions(use);
    const playwright = await import('playwright');
    const launches: Promise<Browser | void>[] = Array.from({ length: roots }, (_, index) =>
      this.acquire(playwright, 'chromium', index, options, use.viewport, {
        userAgent: use.userAgent,
        deviceScaleFactor: use.deviceScaleFactor,
      }),
    );
    if (process.env.MILLWRIGHT_V8_FAST_RESET === '1' && process.env.MILLWRIGHT_V8_CODE_CACHE === '1') {
      const { v8CodeCachePool } = await import('./v8CodeCachePool.js');
      launches.push(v8CodeCachePool.prewarm(use, options, Math.min(config.config.workers, groups.length)));
    }
    await Promise.allSettled(launches);
  }

  // @provenance rule: rule_mw_pool_crash_respawn
  async acquire(
    playwright: typeof Playwright,
    browserName: 'chromium' | 'webkit' | 'firefox',
    rootIdx: number,
    launchOptions: LaunchOptions,
    viewport?: BrowserContextOptions['viewport'],
    device?: Pick<BrowserContextOptions, 'userAgent' | 'deviceScaleFactor'>,
  ): Promise<Browser> {
    const sig = launchOptionsSignature(launchOptions);
    const key = `${browserName}:${rootIdx}:${sig}`;
    const entry = this._browsers.get(key);
    if (entry) {
      const existing = await entry;
      if (existing.isConnected()) {
        return existing;
      }
      if (this._browsers.get(key) === entry) {
        this._browsers.delete(key);
      }
      return this.acquire(playwright, browserName, rootIdx, launchOptions, viewport, device);
    }

    const launchPromise = workerStorage.exit(() =>
      Promise.resolve().then(async () => {
        const options =
          browserName === 'chromium'
            ? await applyMillwrightChromiumLaunchOptions(launchOptions)
            : { ...launchOptions };
        if (
          browserName === 'chromium' &&
          process.env.MILLWRIGHT_PACK_RENDERERS === '1' &&
          process.env.MILLWRIGHT_PACK_V8CC === '1' &&
          !launchOptions.proxy
        ) {
          const defaults: BrowserContextOptions = {
            ...(process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1'
              ? {
                  userAgent: device?.userAgent,
                  deviceScaleFactor: device?.deviceScaleFactor,
                }
              : {}),
            acceptDownloads: true,
            bypassCSP: false,
            colorScheme: 'light',
            hasTouch: false,
            ignoreHTTPSErrors: false,
            isMobile: false,
            javaScriptEnabled: true,
            locale: 'en-US',
            offline: false,
            serviceWorkers: 'allow',
            viewport: viewport ?? { width: 1280, height: 720 },
          };
          const context = await playwright.chromium.launchPersistentContext('', { ...options, ...defaults });
          const browser = context.browser();
          if (!browser) {
            throw Error('Missing packed Chromium root');
          }
          packedProfiles.set(browser, { context, options: defaults });
          return browser;
        }
        return playwright[browserName].launch(options);
      }),
    );
    this._browsers.set(key, launchPromise);
    try {
      const browser = await launchPromise;
      browser.once('disconnected', () => {
        if (this._browsers.get(key) === launchPromise) {
          this._browsers.delete(key);
        }
        for (const cb of this._onDisconnectCallbacks) {
          try {
            cb(browser);
          } catch {
            continue;
          }
        }
      });
      return browser;
    } catch (err) {
      if (this._browsers.get(key) === launchPromise) {
        this._browsers.delete(key);
      }
      throw err;
    }
  }

  hasOpenBrowsers() {
    return this._browsers.size > 0;
  }

  async closeAll() {
    const entries = [...this._browsers.values()];
    this._browsers.clear();
    await Promise.all(
      entries.map(async (p) => {
        try {
          const b = await p;
          if (b && b.isConnected()) {
            await b.close();
          }
        } catch {
          return;
        }
      }),
    );
    await sharedAssetProxy.close();
  }
}

const sharedBrowserPool = new SharedBrowserPool();

const ISOLATED_PW_PROPS = ['_defaultLaunchOptions', '_defaultContextTimeout', '_defaultContextNavigationTimeout'];

function isolatePlaywrightSingleton(playwright: Record<string, unknown>) {
  if (!playwright || playwright.__bwSingletonIsolated) {
    return playwright;
  }
  playwright.__bwSingletonIsolated = true;

  for (const prop of ISOLATED_PW_PROPS) {
    let fallbackVal = playwright[prop];
    Object.defineProperty(playwright, prop, {
      configurable: true,
      enumerable: true,
      get() {
        const store = workerStorage.getStore();
        if (store) {
          const props = (store.pwProps ??= {});
          if (Object.hasOwn(props, prop)) {
            return props[prop];
          }
        }
        return fallbackVal;
      },
      set(val) {
        const store = workerStorage.getStore();
        if (store) {
          const props = (store.pwProps ??= {});
          props[prop] = val;
          return;
        }
        fallbackVal = val;
      },
    });
  }
  return playwright;
}

// @provenance rule: rule_mw_virtual_env_overlay
function installEnvOverlayProxy() {
  const realEnv = process.env;
  const envProxy = new Proxy(realEnv, {
    get(target, prop): unknown {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
        return store.envOverlay[prop];
      }
      return Reflect.get(target, prop);
    },
    set(target, prop, value) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string') {
        store.envOverlay[prop] = String(value);
        return true;
      }
      return Reflect.set(target, prop, value);
    },
    deleteProperty(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string') {
        store.envOverlay[prop] = undefined;
        return true;
      }
      return Reflect.deleteProperty(target, prop);
    },
    has(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
        return store.envOverlay[prop] !== undefined;
      }
      return prop in target;
    },
    ownKeys(target) {
      const store = workerStorage.getStore();
      if (!store) {
        return Reflect.ownKeys(target);
      }
      const keys = new Set(Reflect.ownKeys(target));
      for (const [k, v] of Object.entries(store.envOverlay)) {
        if (v === undefined) {
          keys.delete(k);
        } else {
          keys.add(k);
        }
      }
      return Array.from(keys);
    },
    getOwnPropertyDescriptor(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
        if (store.envOverlay[prop] === undefined) {
          return undefined;
        }
        return { configurable: true, enumerable: true, writable: true, value: store.envOverlay[prop] };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  Object.defineProperty(process, 'env', {
    value: envProxy,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

// @provenance rule: rule_mw_virtual_exit_containment
function installVirtualExitHook() {
  const origProcessExit = process.exit.bind(process);
  process.exit = function millwrightProcessExit(code) {
    const store = workerStorage.getStore();
    if (store && typeof store.crashWithExit === 'function') {
      store.crashWithExit(code ?? 0);
      throw new VirtualWorkerExitError(code ?? 0);
    }
    return origProcessExit(code);
  };
}

// @provenance rule: rule_mw_virtual_chdir_guard
function installVirtualChdirGuard() {
  const origChdir = process.chdir.bind(process);
  process.chdir = function millwrightProcessChdir(directory) {
    if (workerStorage.getStore()) {
      throw new Error(
        `[millwright] process.chdir(${JSON.stringify(directory)}) is not supported in --worker-isolation=virtual mode because it mutates process-wide CWD across concurrent workers. Re-run with --worker-isolation=process for suites that require process.chdir().`,
      );
    }
    return origChdir(directory);
  };
}

let hooksInstalled = false;
function installProcessHooks() {
  if (hooksInstalled) {
    return;
  }
  hooksInstalled = true;

  installEnvOverlayProxy();
  installVirtualExitHook();
  installVirtualChdirGuard();

  process.on('unhandledRejection', (reason) => {
    if (reason instanceof VirtualWorkerExitError) {
      return;
    }
    const store = workerStorage.getStore();
    if (store && store.workerMain && !store.exited) {
      store.workerMain.unhandledError(reason);
      return;
    }
    throw reason;
  });
  process.on('uncaughtException', (error) => {
    if (error instanceof VirtualWorkerExitError) {
      return;
    }
    const store = workerStorage.getStore();
    if (store && store.workerMain && !store.exited) {
      store.workerMain.unhandledError(error);
      return;
    }
    throw error;
  });
}

export {
  packedProfiles,
  workerStorage,
  VirtualWorkerExitError,
  sharedBrowserPool,
  launchOptionsSignature,
  applyMillwrightChromiumLaunchOptions,
  isolatePlaywrightSingleton,
  installProcessHooks,
};

export function restrictArtifacts(dir?: string) {
  if (!dir) {
    return;
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    return;
  }
}

export function setWorkerTimeOrigin(origin: number) {
  const bundle: unknown = module.require('playwright-core/lib/coreBundle');
  if (!bundle || typeof bundle !== 'object' || !('iso' in bundle)) {
    throw new Error('Missing Playwright clock');
  }
  const { iso } = bundle;
  if (!hasWorkerClock(iso)) {
    throw new Error('Missing Playwright time origin setter');
  }
  iso.setTimeOrigin(origin);
}

function hasWorkerClock(value: unknown): value is { setTimeOrigin(origin: number): void } {
  return (
    !!value && typeof value === 'object' && 'setTimeOrigin' in value && typeof value.setTimeOrigin === 'function'
  );
}
