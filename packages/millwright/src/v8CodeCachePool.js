'use strict';

// Zero-Fork Stock-Chromium V8 Bytecode Cache Pool (--v8-code-cache).
//
// Uses slot-scoped persistent Chromium contexts backed by RAM tmpfs (/dev/shm when writable,
// falling back to os.tmpdir()) so Chromium's native V8 GeneratedCodeCache (Default/Code Cache/js/)
// stays hot across sequential tests on the same worker slot without any C++ browser fork.
//
// Between tests on a slot, Millwright performs a full state wipe while keeping Code Cache/js/ intact:
// - Opens a fresh untouched about:blank anchor page and closes every page touched by the prior test.
// - Clears all cookies via Playwright + CDP Network.clearBrowserCookies.
// - Clears localStorage, sessionStorage, IndexedDB, CacheStorage, WebSQL, ServiceWorkers,
//   shared storage, and interest groups for every origin touched during the test via
//   CDP Storage.clearDataForOrigin.
// - Clears permissions, unroutes custom handlers, and resets context overrides.
//
// Trade-off: launchPersistentContext runs one Chromium process per concurrent slot, so this
// opt-in mode delivers its biggest speedup (up to ~1.8x-3x on heavy JS bundles) at moderate
// worker counts (2-8 workers) on JS-heavy SPAs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  workerStorage,
  launchOptionsSignature,
  applyMillwrightChromiumLaunchOptions,
} = require('./asyncContext.js');

const DISQUALIFYING_CONTEXT_KEYS = new Set([
  'recordVideo',
  'recordHar',
  'storageState',
  'clientCertificates',
  'proxy',
  'logger',
  'httpCredentials',
]);

const CLEARABLE_STORAGE_TYPES = [
  'cookies',
  'local_storage',
  'websql',
  'indexeddb',
  'cache_storage',
  'service_workers',
  'shared_storage',
  'interest_groups',
].join(',');

function canUsePersistentSlot(browserName, options, captureVideo, traceActive) {
  if (process.env.MILLWRIGHT_V8_CODE_CACHE !== '1')
    return false;
  if (browserName !== 'chromium' || captureVideo || traceActive)
    return false;
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (DISQUALIFYING_CONTEXT_KEYS.has(key) && options[key] !== undefined)
        return false;
    }
  }
  return true;
}

function stableContextSignature(options) {
  if (!options || typeof options !== 'object')
    return '{}';
  const clean = {};
  for (const k of Object.keys(options).sort()) {
    const v = options[k];
    if (v === undefined)
      continue;
    if (typeof v === 'function')
      return null;
    clean[k] = v;
  }
  try {
    return JSON.stringify(clean);
  } catch {
    return null;
  }
}

function resolveTmpfsBaseDir() {
  try {
    if (fs.existsSync('/dev/shm')) {
      fs.accessSync('/dev/shm', fs.constants.W_OK | fs.constants.X_OK);
      return '/dev/shm';
    }
  } catch {
    // Fall back to os.tmpdir()
  }
  return os.tmpdir();
}

function recordOriginFromUrl(rawUrl, originSet) {
  if (!rawUrl || typeof rawUrl !== 'string')
    return;
  if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))
    return;
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== 'null')
      originSet.add(u.origin);
  } catch {
    // Ignore malformed URLs
  }
}

function attachPageOriginTracker(page, originSet) {
  if (!page || page.__mwV8OriginTracked)
    return;
  page.__mwV8OriginTracked = true;
  try {
    recordOriginFromUrl(page.url(), originSet);
  } catch {}
  page.on('framenavigated', (frame) => {
    try {
      recordOriginFromUrl(frame.url(), originSet);
    } catch {}
  });
  page.on('request', (req) => {
    try {
      recordOriginFromUrl(req.url(), originSet);
    } catch {}
  });
}

// @provenance rule: rule_mw_chromium_shared_v8_cache
class V8CodeCachePool {
  constructor() {
    // key -> slot { key, userDataDir, context, realClose, anchorPage, origins, defaultContextOptions, alive, leased, releasePromise }
    this._slots = new Map();
    this._createdDirs = new Set();
    this._exitHookInstalled = false;
    this.hits = 0;
    this.misses = 0;
  }

  isEnabled() {
    return process.env.MILLWRIGHT_V8_CODE_CACHE === '1';
  }

  _ensureExitCleanup() {
    if (this._exitHookInstalled)
      return;
    this._exitHookInstalled = true;
    process.once('exit', () => {
      for (const dir of this._createdDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Ignore errors on process exit
        }
      }
      this._createdDirs.clear();
    });
  }

  async acquire(playwright, browserName, slotId, launchOptions, combinedContextOptions, captureVideo, traceActive) {
    if (!canUsePersistentSlot(browserName, combinedContextOptions, captureVideo, traceActive))
      return null;

    const ctxSig = stableContextSignature(combinedContextOptions);
    if (!ctxSig)
      return null;

    const launchSig = launchOptionsSignature(launchOptions);
    const key = `${slotId}:${launchSig}:${ctxSig}`;

    let slot = this._slots.get(key);
    if (slot) {
      if (slot.releasePromise) {
        await slot.releasePromise.catch(() => {});
      }
      if (slot.alive && !slot.leased && slot.context) {
        slot.leased = true;
        this.hits++;
        if (slot.anchorPage && !slot.anchorPage.isClosed()) {
          slot.context.__bwWarmPage = slot.anchorPage;
          slot.anchorPage = null;
        }
        return slot;
      }
      // Dead or stale slot — clean it up and recreate
      if (!slot.alive) {
        this._slots.delete(key);
        this._removeDir(slot.userDataDir);
      } else {
        // Slot is somehow currently leased (e.g. second concurrent context inside one test): fall back
        return null;
      }
    }

    this._ensureExitCleanup();
    const baseDir = resolveTmpfsBaseDir();
    const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
    const coordTag = process.env.MILLWRIGHT_COORD_PID ? `${process.env.MILLWRIGHT_COORD_PID}-` : '';
    const userDataDir = path.join(baseDir, `millwright-v8cc-${coordTag}${process.pid}-${slotId}-${hash}`);
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    this._createdDirs.add(userDataDir);
    globalThis.__MILLWRIGHT_HOST_BRIDGE__?.notifyV8DirAdd(userDataDir);

    const effectiveLaunch = await applyMillwrightChromiumLaunchOptions(launchOptions);
    const mergedOpts = {
      ...(combinedContextOptions || {}),
      ...effectiveLaunch,
    };

    const origins = new Set();
    let context;
    try {
      context = await workerStorage.exit(() => playwright.chromium.launchPersistentContext(userDataDir, mergedOpts));
    } catch (err) {
      this._removeDir(userDataDir);
      throw err;
    }

    const realClose = context.close.bind(context);
    const initialPages = context.pages();
    for (const p of initialPages) {
      attachPageOriginTracker(p, origins);
    }
    context.on('page', (page) => attachPageOriginTracker(page, origins));

    const anchorPage = initialPages.length > 0 ? initialPages[0] : null;
    for (let i = 1; i < initialPages.length; i++) {
      await initialPages[i].close().catch(() => {});
    }

    slot = {
      key,
      userDataDir,
      context,
      realClose,
      anchorPage: null,
      origins,
      defaultContextOptions: combinedContextOptions ? { ...combinedContextOptions } : {},
      alive: true,
      leased: true,
      retireOnRelease: false,
      releasePromise: null,
    };

    // A storage reset cannot revoke code installed on the context. Retire
    // the profile before creating any new page that could execute that code.
    for (const method of ['addInitScript', 'exposeFunction', 'exposeBinding', 'routeWebSocket']) {
      const install = context[method].bind(context);
      context[method] = (...args) => {
        slot.retireOnRelease = true;
        return install(...args);
      };
    }

    context.__bwV8Slot = slot;
    if (anchorPage && !anchorPage.isClosed()) {
      context.__bwWarmPage = anchorPage;
    }

    // Intercept context.close() so ending a test wipes & recycles the slot instead of
    // terminating the persistent Chromium process and losing Default/Code Cache/js/.
    context.close = async () => {
      await this.release(slot);
    };

    context.once('close', () => {
      slot.alive = false;
      slot.leased = false;
      if (this._slots.get(key) === slot)
        this._slots.delete(key);
    });

    this._slots.set(key, slot);
    this.misses++;
    return slot;
  }

  async release(slot) {
    if (!slot || !slot.leased)
      return;
    slot.leased = false;
    slot.context.__bwOwnerTestInfo = null;
    slot.context.__bwWarmPage = null;

    if (!slot.alive)
      return;

    const doRelease = async () => {
      if (slot.retireOnRelease) {
        slot.alive = false;
        try {
          await slot.realClose();
        } finally {
          if (this._slots.get(slot.key) === slot)
            this._slots.delete(slot.key);
          this._removeDir(slot.userDataDir);
        }
        return;
      }
      const ctx = slot.context;
      const oldPages = ctx.pages();

      // Collect every origin visited across pages and cookies before clearing
      for (const p of oldPages) {
        try {
          recordOriginFromUrl(p.url(), slot.origins);
          for (const f of p.frames()) {
            recordOriginFromUrl(f.url(), slot.origins);
          }
        } catch {}
      }
      try {
        const cookies = await ctx.cookies();
        for (const c of cookies) {
          if (c && c.domain) {
            const host = c.domain.replace(/^\./, '');
            if (host) {
              slot.origins.add(`http://${host}`);
              slot.origins.add(`https://${host}`);
            }
          }
        }
      } catch {}

      // Open a brand-new untouched anchor page first so Chromium keeps the persistent
      // context alive when all test pages are closed.
      let freshBlank = null;
      try {
        freshBlank = await workerStorage.exit(() => ctx.newPage());
      } catch {
        slot.alive = false;
        return;
      }

      // Wipe browser cookies + per-origin storage via CDP while keeping Code Cache/js/ warm
      let cdp = null;
      try {
        cdp = await workerStorage.exit(() => ctx.newCDPSession(freshBlank));
        await cdp.send('Network.clearBrowserCookies').catch(() => {});
        const originsList = Array.from(slot.origins);
        for (const origin of originsList) {
          await cdp.send('Storage.clearDataForOrigin', {
            origin,
            storageTypes: CLEARABLE_STORAGE_TYPES,
          }).catch(() => {});
        }
      } catch {
        // Fallback cleanup continues below
      } finally {
        if (cdp)
          await cdp.detach().catch(() => {});
      }

      // Close every page touched by the finished test so no JS heap/DOM/listeners survive
      for (const p of oldPages) {
        if (p !== freshBlank && !p.isClosed()) {
          await p.close().catch(() => {});
        }
      }

      // Reset Playwright-level context state
      await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await ctx.clearCookies().catch(() => {});
      await ctx.clearPermissions().catch(() => {});
      const defaults = slot.defaultContextOptions || {};
      await ctx.setExtraHTTPHeaders(defaults.extraHTTPHeaders || {}).catch(() => {});
      await ctx.setGeolocation(defaults.geolocation ?? null).catch(() => {});
      await ctx.setOffline(Boolean(defaults.offline)).catch(() => {});

      slot.origins.clear();
      slot.anchorPage = freshBlank && !freshBlank.isClosed() ? freshBlank : null;
    };

    slot.releasePromise = doRelease().finally(() => {
      slot.releasePromise = null;
    });
    await slot.releasePromise;
  }

  _removeDir(dir) {
    if (!dir)
      return;
    this._createdDirs.delete(dir);
    globalThis.__MILLWRIGHT_HOST_BRIDGE__?.notifyV8DirDel(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  async closeAll() {
    const slots = Array.from(this._slots.values());
    this._slots.clear();
    await Promise.all(
      slots.map(async (slot) => {
        try {
          if (slot.releasePromise)
            await slot.releasePromise.catch(() => {});
          if (slot.alive && slot.realClose)
            await slot.realClose().catch(() => {});
        } catch {
          // Ignore shutdown errors
        } finally {
          slot.alive = false;
          this._removeDir(slot.userDataDir);
        }
      }),
    );
    for (const dir of Array.from(this._createdDirs)) {
      this._removeDir(dir);
    }
  }
}

const v8CodeCachePool = new V8CodeCachePool();

module.exports = {
  V8CodeCachePool,
  v8CodeCachePool,
  canUsePersistentSlot,
};
