'use strict';

const { singleFlight } = require('./singleFlight');

// Zero-Fork Stock-Chromium V8 Bytecode Cache Pool (--v8-code-cache).
//
// Uses slot-scoped persistent Chromium contexts backed by RAM tmpfs (/dev/shm when writable,
// falling back to os.tmpdir()). A reused profile does not guarantee bytecode reuse.
//
// Between tests on a slot, Millwright resets browser state:
// - Opens a fresh untouched about:blank anchor page and closes every page touched by the prior test.
// - Clears all cookies via CDP Network.clearBrowserCookies.
// - Evicts mutable HTTP responses through the slot's loopback proxy.
// - Clears localStorage, sessionStorage, IndexedDB, CacheStorage, WebSQL, ServiceWorkers,
//   shared storage, and interest groups for every origin touched during the test via
//   CDP Storage.clearDataForOrigin.
// - Clears permissions, unroutes custom handlers, and resets context overrides.
//
// launchPersistentContext adds one Chromium browser per slot.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SlotProxy } = require('./slotProxy.js');

const {
  workerStorage,
  launchOptionsSignature,
  applyMillwrightChromiumLaunchOptions,
} = require('./asyncContext.js');

/**
 * @typedef {typeof import('playwright')} Playwright
 * @typedef {import('playwright').LaunchOptions} LaunchOptions
 * @typedef {import('playwright').BrowserContextOptions & Record<string, unknown>} Options
 * @typedef {import('playwright').Page & {__mwV8OriginTracked?: boolean}} Page
 * @typedef {Page & {_routes?: unknown[], _connection?: {toImpl?: (page: Page) => {
 *   delegate?: {_targetId?: string, _mainFrameSession?: {_client?: import('playwright').CDPSession}}
 * }}}} InternalPage
 * @typedef {import('playwright').BrowserContext & import('node:events').EventEmitter & {
 *   __bwWarmPage?: Page | null, __bwOwnerTestInfo?: unknown, __bwV8Slot?: Slot, _routes?: unknown[]
 * }} Context
 * @typedef {{
 *   key: string, userDataDir: string, context: Context, realClose: Context['close'],
 *   sessionFactory: Context['newCDPSession'], proxy: SlotProxy, anchorPage: Page | null,
 *   origins: Set<string>, defaultContextOptions: Options, alive: boolean, leased: boolean,
 *   retireOnRelease: boolean, releasePromise: Promise<void> | null, prewarmed?: boolean,
 *   overrides: Set<string>, listeners: Map<string | symbol, Function[]>
 * }} Slot
 */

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

/** @param {InternalPage} page */
function pageDelegate(page) {
  return page._connection?.toImpl?.(page)?.delegate;
}

/**
 * @param {string} browserName
 * @param {Options} options
 * @param {boolean} captureVideo
 * @param {boolean} traceActive
 */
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

/** @param {Options} options */
function stableContextSignature(options) {
  if (!options || typeof options !== 'object')
    return '{}';
  /** @type {Record<string, unknown>} */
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

/**
 * @param {string} rawUrl
 * @param {Set<string>} originSet
 */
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

/**
 * @param {Page} page
 * @param {Set<string>} originSet
 */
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

class V8CodeCachePool {
  constructor() {
    // key -> slot { key, userDataDir, context, realClose, anchorPage, origins, defaultContextOptions, alive, leased, releasePromise }
    /** @type {Map<string, Slot>} */
    this._slots = new Map();
    /** @type {Map<string, Promise<Slot>>} */
    this._creating = new Map();
    /** @type {Map<string, Promise<string>>} */
    this._seeds = new Map();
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

  /**
   * @param {import('@playwright/test').PlaywrightWorkerOptions&Partial<import('@playwright/test').PlaywrightTestOptions>} use
   * @param {LaunchOptions} launchOptions
   * @param {number} count
   */
  async prewarm(use, launchOptions, count) {
    if (process.env.MILLWRIGHT_V8_PRESEED_URL || count > 10 ||
        (use.trace && use.trace !== 'off') || (use.video && use.video !== 'off'))
      return;
    // Predict the pinned Playwright fixture defaults. acquire() still requires
    // an exact match at dispatch, including any per-test overrides.
    /** @type {Options} */
    const options = {
      acceptDownloads: true, bypassCSP: false, colorScheme: 'light', hasTouch: false,
      ignoreHTTPSErrors: false, isMobile: false, javaScriptEnabled: true, locale: 'en-US',
      offline: false, viewport: { width: 1280, height: 720 }, serviceWorkers: 'allow',
      baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL, ...use.contextOptions,
    };
    for (const key of [...Object.keys(options), ...DISQUALIFYING_CONTEXT_KEYS, 'deviceScaleFactor',
      'extraHTTPHeaders', 'geolocation', 'permissions', 'timezoneId', 'userAgent']) {
      const value = use[/** @type {keyof typeof use} */ (key)];
      if (value !== undefined) options[key] = value;
    }
    await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
      const slot = await this.acquire(require('playwright'), 'chromium', index, launchOptions, options, false, false);
      if (slot) {
        slot.prewarmed = true;
        slot.leased = false;
      }
    }));
  }

  /**
   * @param {Playwright} playwright
   * @param {string} browserName
   * @param {number} slotId
   * @param {LaunchOptions} launchOptions
   * @param {Options} combinedContextOptions
   * @param {boolean} captureVideo
   * @param {boolean} traceActive
   */
  async acquire(playwright, browserName, slotId, launchOptions, combinedContextOptions, captureVideo, traceActive) {
    if (launchOptions?.proxy || launchOptions?.args?.some(arg => /^--(?:no-proxy|proxy-|ignore-certificate-errors)/.test(arg)) ||
        !canUsePersistentSlot(browserName, combinedContextOptions, captureVideo, traceActive))
      return null;

    const ctxSig = stableContextSignature(combinedContextOptions);
    if (!ctxSig)
      return null;

    const launchSig = launchOptionsSignature(launchOptions);
    const key = `${slotId}:${launchSig}:${ctxSig}`;

    const slot = this._slots.get(key);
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
        if (this._slots.get(key) !== slot) return null;
        this._slots.delete(key);
        this._removeDir(slot.userDataDir);
      } else {
        // Slot is somehow currently leased (e.g. second concurrent context inside one test): fall back
        return null;
      }
    }

    // Persistent slots are exclusive: a concurrent caller uses an isolated context.
    if (this._creating.has(key)) return null;
    return singleFlight(this._creating, key, async () => {
      this._ensureExitCleanup();
      const url = process.env.MILLWRIGHT_V8_PRESEED_URL;
      let seed;
      if (url) {
        const seedKey = JSON.stringify([url, launchSig, ctxSig]);
        seed = await singleFlight(this._seeds, seedKey, () => workerStorage.exit(() =>
          this._warmSeed(playwright, launchOptions, combinedContextOptions, url, seedKey)));
      }
      return this._createSlot(playwright, launchOptions, combinedContextOptions, key, slotId, seed);
    }, false);
  }

  /**
   * @param {Playwright} playwright
   * @param {LaunchOptions} launchOptions
   * @param {Options} options
   * @param {string} url
   * @param {string} key
   */
  async _warmSeed(playwright, launchOptions, options, url, key) {
    const slot = await this._createSlot(playwright, launchOptions, { ...options, serviceWorkers: 'block' }, key, 'seed');
    try {
      for (let i = 0; i < 2; i++) {
        const page = slot.context.__bwWarmPage || slot.anchorPage;
        slot.anchorPage = null;
        slot.leased = true;
        if (!page) throw new Error('Missing V8 seed page');
        const response = await page.goto(url, { timeout: 15000 });
        if (!response?.ok()) throw new Error(`V8 seed navigation failed: ${response?.status()}`);
        await this.release(slot);
        if (!slot.alive) throw new Error('V8 seed reset failed');
      }
    } finally {
      // Flush Simple Cache indexes before any reader can copy the profile.
      await slot.realClose();
    }
    console.log('[millwright] V8 seed ready after two loads');
    return slot.userDataDir;
  }

  /**
   * @param {Playwright} playwright
   * @param {LaunchOptions} launchOptions
   * @param {Options} combinedContextOptions
   * @param {string} key
   * @param {string|number} slotId
   * @param {string} [seed]
   */
  // @provenance rule: rule_mw_slot_fetch
  async _createSlot(playwright, launchOptions, combinedContextOptions, key, slotId, seed) {
    const baseDir = resolveTmpfsBaseDir();
    const coordTag = process.env.MILLWRIGHT_COORD_PID ? `${process.env.MILLWRIGHT_COORD_PID}-` : '';
    // Never reopen a retired profile, even if removal failed.
    const userDataDir = fs.mkdtempSync(path.join(baseDir, `millwright-v8cc-${coordTag}${process.pid}-${slotId}-`));
    this._createdDirs.add(userDataDir);
    globalThis.__MILLWRIGHT_HOST_BRIDGE__?.notifyV8DirAdd(userDataDir);

    const origins = new Set();
    /** @type {Context} */
    let context;
    let proxy;
    try {
      if (seed) {
        for (const sub of ['Default/Cache', 'Default/Code Cache/js'])
          await fs.promises.cp(path.join(seed, sub), path.join(userDataDir, sub), { recursive: true });
      }
      proxy = new SlotProxy(process.env.MILLWRIGHT_HTTPS_CACHE_ORIGIN);
      const args = [...(launchOptions?.args || []), '--disable-features=BackgroundResourceFetch'];
      if (process.env.MILLWRIGHT_V8_FAST_RESET === '1' && !args.some(arg => arg.startsWith('--renderer-process-limit=')))
        args.push('--renderer-process-limit=1');
      if (proxy.identity)
        args.push(`--ignore-certificate-errors-spki-list=${proxy.identity.pin}`);
      const effectiveLaunch = await applyMillwrightChromiumLaunchOptions({
        ...launchOptions, args, proxy: { server: await proxy.ensureStarted() },
      });
      const mergedOpts = { ...combinedContextOptions, ...effectiveLaunch };
      context = /** @type {Context} */ (await workerStorage.exit(() => playwright.chromium.launchPersistentContext(userDataDir, mergedOpts)));
    } catch (err) {
      await proxy?.close();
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

    /** @type {Slot} */
    const slot = {
      overrides: new Set(),
      listeners: new Map(),
      key,
      userDataDir,
      context,
      realClose,
      sessionFactory: context.newCDPSession,
      proxy,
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
    for (const method of /** @type {const} */ (['addInitScript', 'exposeFunction', 'exposeBinding', 'routeWebSocket'])) {
      const install = context[method];
      Object.assign(context, {
        [method](/** @type {unknown[]} */ ...args) {
          slot.retireOnRelease = true;
          return Reflect.apply(install, context, args);
        },
      });
    }

    context.__bwV8Slot = slot;
    // Avoid broadcasting unchanged emulation options to every target.
    for (const method of /** @type {const} */ (['setOffline', 'setExtraHTTPHeaders', 'setGeolocation'])) {
      const apply = context[method];
      Object.assign(context, {
        [method](/** @type {unknown[]} */ ...args) {
          slot.overrides.add(method);
          return Reflect.apply(apply, context, args);
        },
      });
    }
    if (anchorPage && !anchorPage.isClosed()) {
      context.__bwWarmPage = anchorPage;
    }

    // Keep the Chromium process only if the slot can be reset.
    context.close = async () => {
      await this.release(slot);
    };

    context.once('close', () => {
      void proxy.close();
      slot.alive = false;
      slot.leased = false;
      if (this._slots.get(key) === slot)
        this._slots.delete(key);
    });

    slot.listeners = new Map(context.eventNames().map(name => [name, context.rawListeners(name)]));
    this._slots.set(key, slot);
    if (slotId !== 'seed') this.misses++;
    return slot;
  }

  /** @param {Slot} slot */
  _listenersChanged(slot) {
    const events = slot.context.eventNames();
    return events.length !== slot.listeners.size || events.some(name => {
      const before = slot.listeners.get(name);
      const after = slot.context.rawListeners(name);
      return !before || before.length !== after.length || before.some((fn, i) => fn !== after[i]);
    });
  }

  /** @param {Slot} slot */
  async _retire(slot) {
    slot.alive = false;
    try {
      await slot.realClose();
    } finally {
      if (this._slots.get(slot.key) === slot)
        this._slots.delete(slot.key);
      this._removeDir(slot.userDataDir);
    }
  }

  // @provenance rule: rule_mw_chromium_shared_v8_cache
  // @provenance rule: rule_mw_http_cache_isolation
  /** @param {Slot} slot */
  async release(slot) {
    if (!slot || !slot.leased)
      return;
    slot.leased = false;
    slot.context.__bwOwnerTestInfo = null;
    slot.context.__bwWarmPage = null;

    if (!slot.alive)
      return;

    const reset = async () => {
      const ctx = slot.context;
      const oldPages = ctx.pages();

      // Session storage dies with the old pages. A cookie domain isn't a
      // storage origin (it has no port); clear cookies profile-wide instead.
      for (const p of oldPages) {
        recordOriginFromUrl(p.url(), slot.origins);
        for (const f of p.frames())
          recordOriginFromUrl(f.url(), slot.origins);
      }
      // Start the replacement before closing old targets. Do not clear data
      // until all pagehide handlers have finished writing.
      const defaults = slot.defaultContextOptions || {};
      const fast = process.env.MILLWRIGHT_V8_FAST_RESET === '1';
      // On clean slots Target.createTarget and Target.closeTarget travel
      // in order on the same browser pipe. Overlap renderer initialization
      // with close, but never race interception/emulation changes with it.
      const overlap = fast && ctx._routes?.length === 0 && !slot.overrides.size &&
        !defaults.offline && !defaults.extraHTTPHeaders;
      const closePages = () => oldPages.filter(p => !p.isClosed()).map(p => p.close());
      // Only borrow a stateful session on a target we are about to destroy.
      // Busy proxies, page routing and other partitions use the clean document.
      const old = /** @type {InternalPage} */ (oldPages[0]);
      const delegate = overlap && process.env.MILLWRIGHT_V8_IN_PLACE !== '0' &&
        oldPages.length === 1 && old._routes?.length === 0 &&
        ctx.newCDPSession === slot.sessionFactory && slot.proxy.mutable.size && !slot.proxy.pending &&
        slot.origins.size === 1 && old.url().startsWith(`${[...slot.origins][0]}/`) && pageDelegate(old);
      const evictionSession = delegate && delegate._mainFrameSession?._client;
      const closeOld = () => {
        if (evictionSession && delegate._targetId)
          return [slot.proxy.evictInPlace(slot.origins, evictionSession, delegate._targetId).then(() => old.close())];
        return overlap ? closePages() : [];
      };
      const [freshBlank] = await Promise.all([
        workerStorage.exit(() => ctx.newPage()),
        ctx.unrouteAll({ behavior: 'ignoreErrors' }),
        (defaults.offline || slot.overrides.has('setOffline')) && ctx.setOffline(false),
        (defaults.extraHTTPHeaders || slot.overrides.has('setExtraHTTPHeaders')) && ctx.setExtraHTTPHeaders({}),
        ctx.clearPermissions(),
        slot.overrides.has('setGeolocation') && ctx.setGeolocation(defaults.geolocation ?? null),
        ...closeOld(),
      ]);
      // On the replacement target borrow only for stateless commands.
      const borrowed = overlap && !slot.proxy.mutable.size && ctx.newCDPSession === slot.sessionFactory &&
        pageDelegate(freshBlank)?._mainFrameSession?._client;
      const [cdp] = await Promise.all([
        borrowed || workerStorage.exit(() => ctx.newCDPSession(freshBlank)),
        ...(overlap ? [] : closePages()),
      ]);
      let anchor = freshBlank;
      try {
        // A tunneled response has no observable cache policy. Never reuse
        // its profile, or issue an eviction through an untrusted path.
        if ([...slot.origins].some(origin => origin.startsWith('https:') && origin !== slot.proxy.origin?.origin))
          throw new Error('Untracked HTTPS partition');
        await Promise.all([
          cdp.send('Network.clearBrowserCookies'),
          ...Array.from(slot.origins, origin => cdp.send('Storage.clearDataForOrigin', {
            origin, storageTypes: CLEARABLE_STORAGE_TYPES,
          })),
          !borrowed && cdp.send('Network.setBypassServiceWorker', { bypass: true }),
        ]);
        if (borrowed && slot.proxy.mutable.size)
          throw new Error('Late mutable response during cleanup');
        if (slot.proxy.mutable.size) {
          // Keep the eviction document out of the next test's history.
          // Build its untouched replacement while the local POSTs run.
          [anchor] = await Promise.all([
            workerStorage.exit(() => ctx.newPage()),
            slot.proxy.evict(freshBlank, slot.origins, cdp),
          ]);
        }
      } finally {
        if (!borrowed) await cdp.detach();
      }

      // Reset Playwright-level context state
      if (defaults.extraHTTPHeaders) await ctx.setExtraHTTPHeaders(defaults.extraHTTPHeaders);
      if (defaults.offline) await ctx.setOffline(true);
      slot.overrides.clear();

      if (anchor !== freshBlank)
        await freshBlank.close();
      if (anchor.isClosed() || ctx.pages().length !== 1 || anchor.url() !== 'about:blank')
        throw new Error('Expected one untouched blank page after cleanup');
      slot.origins.clear();
      slot.proxy.resetToken = null;
      slot.anchorPage = anchor;
    };

    const doRelease = async () => {
      if (slot.retireOnRelease || this._listenersChanged(slot))
        return this._retire(slot);
      try {
        await reset();
      } catch (error) {
        console.warn(`[millwright] Discarding V8 slot after cleanup failed: ${error instanceof Error ? error.message : error}`);
        return this._retire(slot);
      }
    };
    slot.releasePromise = doRelease().finally(() => {
      slot.releasePromise = null;
    });
    await slot.releasePromise;
  }

  /** @param {string} dir */
  _removeDir(dir) {
    if (!dir)
      return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Leave the path registered for shutdown cleanup.
      return;
    }
    this._createdDirs.delete(dir);
    globalThis.__MILLWRIGHT_HOST_BRIDGE__?.notifyV8DirDel(dir);
  }

  async closeAll() {
    await Promise.allSettled(this._creating.values());
    this._seeds.clear();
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
