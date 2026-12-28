'use strict';

/**
 * @typedef {import('playwright').LaunchOptions} LaunchOptions
 * @typedef {import('playwright').Browser} Browser
 * @typedef {{config: {workers: number}, projects: {id: string, project: {use: import('@playwright/test').PlaywrightWorkerOptions}}[]}} RunnerConfig
 */

// Shared AsyncLocalStorage context & in-process pooled Browser manager for
// Millwright's single-isolate virtual worker engine (--worker-isolation=virtual).

const { AsyncLocalStorage } = require('node:async_hooks');
const { sharedAssetProxy } = require('./assetCache.js');

const workerStorage = new AsyncLocalStorage();
/** @type {WeakMap<Browser, {context: import('playwright').BrowserContext, options: import('playwright').BrowserContextOptions}>} */
const packedProfiles = new WeakMap();

class VirtualWorkerExitError extends Error {
  /** @param {number | string} code */
  constructor(code) {
    super(`Virtual worker exited with code ${code}`);
    this.name = 'VirtualWorkerExitError';
    this.exitCode = code;
    this.isMillwrightVirtualExit = true;
  }
}

const IGNORED_LAUNCH_SIG_KEYS = new Set([
  'tracesDir',
  'artifactsDir',
  'handleSIGINT',
  'handleSIGTERM',
  'handleSIGHUP',
]);

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function stableNormalize(value) {
  if (value === null || value === undefined || typeof value !== 'object')
    return value;
  if (Array.isArray(value))
    return value.map(stableNormalize);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const v = Reflect.get(value, k);
    if (v === undefined || typeof v === 'function')
      continue;
    out[k] = stableNormalize(v);
  }
  return out;
}

// @provenance rule: rule_mw_pool_launch_key
/** @param {LaunchOptions} launchOptions */
function launchOptionsSignature(launchOptions) {
  /** @type {Record<string, unknown>} */
  const clean = {};
  if (launchOptions && typeof launchOptions === 'object') {
    for (const k of Object.keys(launchOptions).sort()) {
      if (IGNORED_LAUNCH_SIG_KEYS.has(k))
        continue;
      const v = Reflect.get(launchOptions, k);
      if (v === undefined || typeof v === 'function')
        continue;
      clean[k] = stableNormalize(v);
    }
  }
  if (!('headless' in clean))
    clean.headless = true;
  return JSON.stringify(clean);
}

// @provenance rule: rule_mw_proxy_route_precedence
/** @param {LaunchOptions} effectiveOpts */
async function applyAssetProxyLaunchOption(effectiveOpts) {
  if ((process.env.MILLWRIGHT_ASSET_CACHE === '1' || process.env.MILLWRIGHT_PACK_RENDERERS === '1') && !effectiveOpts.proxy) {
    const proxyUrl = process.env.MILLWRIGHT_SHARED_PROXY_URL || await sharedAssetProxy.ensureStarted();
    effectiveOpts.proxy = { server: proxyUrl };
    const pin = process.env.MILLWRIGHT_SHARED_PROXY_URL ? process.env.MILLWRIGHT_SHARED_PROXY_PIN : sharedAssetProxy.launchPin();
    if (pin)
      effectiveOpts.args = [...(effectiveOpts.args || []), `--ignore-certificate-errors-spki-list=${pin}`];
  }
}

// @provenance rule: rule_mw_fast_headless_media_parity
/** @param {LaunchOptions} effectiveOpts */
function applyFastHeadlessLaunchArgs(effectiveOpts) {
  if (process.env.MILLWRIGHT_FAST_HEADLESS !== '1')
    return;
  const existingArgs = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
  // Verified by docs/research/chromium-spikes/stock-chromium-tuning.md + real GHA ubuntu-latest:
  // Merge Playwright's 4 hover/pointer blink settings with imagesEnabled=false
  // (-31.5% wall time, -35.3% steady PSS, preserves hover/pointer media queries & WebGL).
  // NOTE: --in-process-gpu is intentionally omitted because SwANGLE EGL fails in-process on headless GHA VMs.
  const mergedBlink = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false';
  const filteredArgs = existingArgs.filter(a => !String(a).startsWith('--blink-settings='));
  filteredArgs.push(mergedBlink);
  effectiveOpts.args = filteredArgs;
  const existingIgnore = Array.isArray(effectiveOpts.ignoreDefaultArgs) ? [...effectiveOpts.ignoreDefaultArgs] : [];
  if (effectiveOpts.ignoreDefaultArgs !== true) {
    const defaultBlink = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';
    if (!existingIgnore.includes(defaultBlink))
      existingIgnore.push(defaultBlink);
    effectiveOpts.ignoreDefaultArgs = existingIgnore;
  }
}

/** @param {LaunchOptions} launchOptions */
// @provenance rule: rule_mw_packed_budget
async function applyMillwrightChromiumLaunchOptions(launchOptions) {
  const effectiveOpts = { ...(launchOptions || {}) };
  await applyAssetProxyLaunchOption(effectiveOpts);
  if (process.env.MILLWRIGHT_PACK_RENDERERS === '1') {
    const os = require('node:os');
    const args = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
    if (!args.includes('--disable-site-isolation-trials'))
      args.push('--disable-site-isolation-trials');
    const limit = Math.max(1, Number(process.env.MILLWRIGHT_RENDERER_LIMIT || (os.availableParallelism() >= 4 ? 8 : 4)));
    const filtered = args.filter(a => !String(a).startsWith('--renderer-process-limit='));
    filtered.push(`--renderer-process-limit=${limit}`);
    if (process.env.MILLWRIGHT_PACK_V8CC === '1') {
      const disabled = ['SplitCodeCacheByNetworkIsolationKey', 'BackgroundResourceFetch'];
      if (process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1') {
        // Blink rejects bytecode if its original HTTP response time changes.
        // Only the shared asset alias has the same URL across packed tests.
        disabled.push('SplitCacheByNetworkIsolationKey');
        filtered.push('--enable-features=UsePersistentCacheForCodeCache', '--v8-cache-options=code');
      }
      filtered.push(`--disable-features=${disabled.join(',')}`);
    }
    effectiveOpts.args = filtered;
  }
  applyFastHeadlessLaunchArgs(effectiveOpts);

  const fs = require('node:fs');
  if (process.env.MILLWRIGHT_LAZY_PAINT === '1' && effectiveOpts.headless !== false) {
    // Zero-fork stock chrome-headless-shell lazy paint via HeadlessExperimental.beginFrame({ noDisplayUpdates: true }).
    // --disable-threaded-animation keeps @keyframes opacity/transform animations on Blink's main thread so
    // animationend / Radix UI / Tailwind exit animations still fire reliably with noDisplayUpdates: true.
    const args = Array.isArray(effectiveOpts.args) ? [...effectiveOpts.args] : [];
    if (!args.includes('--enable-begin-frame-control'))
      args.push('--enable-begin-frame-control');
    if (!args.includes('--run-all-compositor-stages-before-draw'))
      args.push('--run-all-compositor-stages-before-draw');
    if (!args.includes('--disable-threaded-animation'))
      args.push('--disable-threaded-animation');
    effectiveOpts.args = args;
  }
  if (!effectiveOpts.executablePath && process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    effectiveOpts.executablePath = process.env.CHROME_BIN;
  }
  return effectiveOpts;
}

class SharedBrowserPool {
  constructor() {
    // key: `${browserName}:${rootIdx}:${launchSignature}` -> Promise<Browser>
    /** @type {Map<string, Promise<Browser>>} */
    this._browsers = new Map();
    this._onDisconnectCallbacks = new Set();
  }

  /** @param {(browser: Browser) => void} cb */
  onDisconnect(cb) {
    this._onDisconnectCallbacks.add(cb);
  }

  /**
   * @param {RunnerConfig} config
   * @param {{projectId: string}[]} groups
   */
  async prewarm(config, groups) {
    const roots = Math.min(Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS), config.config.workers, groups.length);
    if (!(roots > 0) || !groups.every(g => g.projectId === groups[0].projectId))
      return;
    const use = config.projects.find(p => p.id === groups[0].projectId)?.project.use;
    if (!use || (use.browserName ?? 'chromium') !== 'chromium' || use.connectOptions)
      return;
    const options = { handleSIGINT: false, ...use.launchOptions };
    options.headless = use.headless ?? options.headless ?? true;
    options.channel = use.channel ?? options.channel;
    // A speculative failure should be reported by the actual browser fixture.
    /** @type {Promise<Browser | void>[]} */
    const launches = Array.from({ length: roots }, (_, index) =>
      this.acquire(require('playwright'), 'chromium', index, options, Reflect.get(use, 'viewport'), {
        userAgent: Reflect.get(use, 'userAgent'), deviceScaleFactor: Reflect.get(use, 'deviceScaleFactor'),
      }));
    if (process.env.MILLWRIGHT_V8_FAST_RESET === '1' && process.env.MILLWRIGHT_V8_CODE_CACHE === '1') {
      const { v8CodeCachePool } = require('./v8CodeCachePool.js');
      launches.push(v8CodeCachePool.prewarm(use, options, Math.min(config.config.workers, groups.length)));
    }
    await Promise.allSettled(launches);
  }

  // @provenance rule: rule_mw_pool_crash_respawn
  /**
   * @param {typeof import('playwright')} playwright
   * @param {'chromium' | 'webkit' | 'firefox'} browserName
   * @param {number} rootIdx
   * @param {LaunchOptions} launchOptions
   * @param {import('playwright').BrowserContextOptions['viewport']} [viewport]
   * @param {Pick<import('playwright').BrowserContextOptions, 'userAgent' | 'deviceScaleFactor'>} [device]
   * @returns {Promise<Browser>}
   */
  async acquire(playwright, browserName, rootIdx, launchOptions, viewport, device) {
    const sig = launchOptionsSignature(launchOptions);
    const key = `${browserName}:${rootIdx}:${sig}`;
    const entry = this._browsers.get(key);
    if (entry) {
      const existing = await entry;
      if (existing.isConnected()) return existing;
      if (this._browsers.get(key) === entry) this._browsers.delete(key);
      return this.acquire(playwright, browserName, rootIdx, launchOptions, viewport, device);
    }

    // Publish the entire flight before option preparation can yield or re-enter.
    const launchPromise = workerStorage.exit(() => Promise.resolve().then(async () => {
      const options = browserName === 'chromium'
        ? await applyMillwrightChromiumLaunchOptions(launchOptions)
        : { ...launchOptions };
      if (browserName === 'chromium' && process.env.MILLWRIGHT_PACK_RENDERERS === '1' &&
          process.env.MILLWRIGHT_PACK_V8CC === '1' && !launchOptions.proxy) {
        // Empty path requests a fresh, Playwright-owned temporary profile per root.
        /** @type {import('playwright').BrowserContextOptions} */
        const defaults = {
          ...(process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' ? {
            userAgent: device?.userAgent, deviceScaleFactor: device?.deviceScaleFactor,
          } : {}),
          acceptDownloads: true, bypassCSP: false, colorScheme: 'light', hasTouch: false,
          ignoreHTTPSErrors: false, isMobile: false, javaScriptEnabled: true, locale: 'en-US',
          offline: false, serviceWorkers: 'allow', viewport: viewport ?? { width: 1280, height: 720 },
        };
        const context = await playwright.chromium.launchPersistentContext('', { ...options, ...defaults });
        const browser = context.browser();
        if (!browser) throw Error('Missing packed Chromium root');
        packedProfiles.set(browser, { context, options: defaults });
        return browser;
      }
      return playwright[browserName].launch(options);
    }));
    this._browsers.set(key, launchPromise);
    try {
      const browser = await launchPromise;
      browser.once('disconnected', () => {
        if (this._browsers.get(key) === launchPromise)
          this._browsers.delete(key);
        for (const cb of this._onDisconnectCallbacks) {
          try { cb(browser); } catch {}
        }
      });
      return browser;
    } catch (err) {
      if (this._browsers.get(key) === launchPromise)
        this._browsers.delete(key);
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
          if (b && b.isConnected())
            await b.close();
        } catch {
          // Ignore errors during shutdown
        }
      }),
    );
    await sharedAssetProxy.close();
  }
}

const sharedBrowserPool = new SharedBrowserPool();

const ISOLATED_PW_PROPS = [
  '_defaultLaunchOptions',
  '_defaultContextTimeout',
  '_defaultContextNavigationTimeout',
];

/** @param {Record<string, unknown>} playwright */
function isolatePlaywrightSingleton(playwright) {
  if (!playwright || playwright.__bwSingletonIsolated)
    return playwright;
  playwright.__bwSingletonIsolated = true;

  for (const prop of ISOLATED_PW_PROPS) {
    let fallbackVal = playwright[prop];
    Object.defineProperty(playwright, prop, {
      configurable: true,
      enumerable: true,
      get() {
        const store = workerStorage.getStore();
        if (store) {
          if (!store.pwProps) store.pwProps = Object.create(null);
          if (prop in store.pwProps)
            return store.pwProps[prop];
        }
        return fallbackVal;
      },
      set(val) {
        const store = workerStorage.getStore();
        if (store) {
          if (!store.pwProps) store.pwProps = Object.create(null);
          store.pwProps[prop] = val;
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
    get(target, prop) {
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
        // Tombstone with undefined so deleting an inherited host env var masks it in this worker
        // and lets _emitProducedEnv emit [prop, null] on teardown.
        store.envOverlay[prop] = undefined;
        return true;
      }
      return Reflect.deleteProperty(target, prop);
    },
    has(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop))
        return store.envOverlay[prop] !== undefined;
      return prop in target;
    },
    ownKeys(target) {
      const store = workerStorage.getStore();
      if (!store)
        return Reflect.ownKeys(target);
      const keys = new Set(Reflect.ownKeys(target));
      for (const [k, v] of Object.entries(store.envOverlay)) {
        if (v === undefined)
          keys.delete(k);
        else
          keys.add(k);
      }
      return Array.from(keys);
    },
    getOwnPropertyDescriptor(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
        if (store.envOverlay[prop] === undefined)
          return undefined;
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
  const origProcessExit = process.exit;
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
  if (hooksInstalled)
    return;
  hooksInstalled = true;

  installEnvOverlayProxy();
  installVirtualExitHook();
  installVirtualChdirGuard();

  // 4. Route unhandled rejections / uncaught exceptions to the owning virtual worker
  process.on('unhandledRejection', (reason) => {
    if (reason instanceof VirtualWorkerExitError)
      return;
    const store = workerStorage.getStore();
    if (store && store.workerMain && !store.exited) {
      store.workerMain.unhandledError(reason);
      return;
    }
    throw reason;
  });
  process.on('uncaughtException', (error) => {
    if (error instanceof VirtualWorkerExitError)
      return;
    const store = workerStorage.getStore();
    if (store && store.workerMain && !store.exited) {
      store.workerMain.unhandledError(error);
      return;
    }
    throw error;
  });
}

module.exports = {
  packedProfiles,
  workerStorage,
  VirtualWorkerExitError,
  sharedBrowserPool,
  launchOptionsSignature,
  applyMillwrightChromiumLaunchOptions,
  isolatePlaywrightSingleton,
  installProcessHooks,
};
