'use strict';

// Shared AsyncLocalStorage context & in-process pooled Browser manager for
// Bloodwright's single-isolate virtual worker engine (--worker-isolation=virtual).

const { AsyncLocalStorage } = require('node:async_hooks');
const { sharedAssetProxy } = require('./assetCache.cjs');

const workerStorage = new AsyncLocalStorage();

class VirtualWorkerExitError extends Error {
  constructor(code) {
    super(`Virtual worker exited with code ${code}`);
    this.name = 'VirtualWorkerExitError';
    this.exitCode = code;
    this.isBloodwrightVirtualExit = true;
  }
}

class SharedBrowserPool {
  constructor() {
    // key: `${browserName}:${rootIdx}:${launchSignature}` -> Promise<Browser>
    this._browsers = new Map();
  }

  async acquire(playwright, browserName, rootIdx, launchOptions) {
    // Key by browserName + rootIdx + executablePath/channel/headless so distinct project configs stay separate
    const sig = JSON.stringify({
      executablePath: launchOptions?.executablePath || '',
      channel: launchOptions?.channel || '',
      headless: launchOptions?.headless ?? true,
    });
    const key = `${browserName}:${rootIdx}:${sig}`;
    let entry = this._browsers.get(key);
    if (entry) {
      const existing = await entry;
      if (existing.isConnected())
        return existing;
      // Pooled browser crashed/disconnected — respawn cleanly
      this._browsers.delete(key);
    }
    const effectiveOpts = { ...(launchOptions || {}) };
    if (browserName === 'chromium' && process.env.BLOODWRIGHT_ASSET_CACHE === '1' && !effectiveOpts.proxy) {
      const proxyUrl = await sharedAssetProxy.ensureStarted();
      effectiveOpts.proxy = { server: proxyUrl };
    }
    if (browserName === 'chromium' && process.env.BLOODWRIGHT_FAST_HEADLESS === '1') {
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
    const launchPromise = playwright[browserName].launch(effectiveOpts);
    this._browsers.set(key, launchPromise);
    try {
      return await launchPromise;
    } catch (err) {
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

let hooksInstalled = false;
function installProcessHooks() {
  if (hooksInstalled)
    return;
  hooksInstalled = true;

  // 1. AsyncLocalStorage-isolated process.env overlay for virtual workers
  const realEnv = process.env;
  const envProxy = new Proxy(realEnv, {
    get(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
        return store.envOverlay[prop];
      }
      return target[prop];
    },
    set(target, prop, value) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string') {
        store.envOverlay[prop] = String(value);
        return true;
      }
      target[prop] = value;
      return true;
    },
    deleteProperty(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string') {
        delete store.envOverlay[prop];
        return true;
      }
      return delete target[prop];
    },
    has(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop))
        return true;
      return prop in target;
    },
    ownKeys(target) {
      const store = workerStorage.getStore();
      if (!store)
        return Reflect.ownKeys(target);
      return Array.from(new Set([...Reflect.ownKeys(target), ...Object.keys(store.envOverlay)]));
    },
    getOwnPropertyDescriptor(target, prop) {
      const store = workerStorage.getStore();
      if (store && typeof prop === 'string' && Object.prototype.hasOwnProperty.call(store.envOverlay, prop)) {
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

  // 2. Contain process.exit(code) inside virtual workers without killing coordinator or sibling slots
  const origProcessExit = process.exit.bind(process);
  process.exit = function bloodwrightProcessExit(code = 0) {
    const store = workerStorage.getStore();
    if (store && typeof store.crashWithExit === 'function') {
      store.crashWithExit(code ?? 0);
      throw new VirtualWorkerExitError(code ?? 0);
    }
    return origProcessExit(code);
  };

  // 3. Route unhandled rejections / uncaught exceptions to the owning virtual worker
  process.on('unhandledRejection', (reason) => {
    if (reason && reason.isBloodwrightVirtualExit)
      return;
    const store = workerStorage.getStore();
    if (store && store.workerMain && !store.exited) {
      store.workerMain.unhandledError(reason);
    }
  });
  process.on('uncaughtException', (error) => {
    if (error && error.isBloodwrightVirtualExit)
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
  workerStorage,
  VirtualWorkerExitError,
  sharedBrowserPool,
  installProcessHooks,
};
