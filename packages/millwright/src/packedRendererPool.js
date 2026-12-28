'use strict';

const { singleFlight } = require('./singleFlight');

/**
 * @typedef {import('playwright').Browser} Browser
 * @typedef {import('playwright').BrowserContext} Context
 * @typedef {import('playwright').BrowserContextOptions} ContextOptions
 * @typedef {import('playwright').Page} Page
 * @typedef {import('playwright').Frame} Frame
 * @typedef {import('@playwright/test').TestInfo} TestInfo
 * @typedef {import('./configLoader').PackConfig} PackConfig
 * @typedef {import('./configLoader').Pattern} Pattern
 * @typedef {Parameters<Page['route']>} RouteArgs
 * @typedef {{expectedText?: {string?: string}[]}} ExpectOptions
 * @typedef {(expression: string, options: ExpectOptions) => Promise<{received?: unknown}>} FrameExpect
 */

// Phase 3A: Zero-Fork Single-Renderer Multi-Test Packing (--pack-renderers).
//
// Packs 16-96 concurrent isolated tests onto a small fixed pool of K warm Chromium
// Renderer OS processes (--disable-site-isolation-trials --renderer-process-limit=K) inside
// a shared BrowserContext, while isolating every test on its own RFC 6761 synthetic loopback
// origin (`http://t<seq>.mw.localhost[:<port>]`) rewritten transparently by Millwright's
// loopback proxy (`sharedAssetProxy`):
// - Chromium natively isolates localStorage, sessionStorage, IndexedDB, CacheStorage,
//   ServiceWorkers, and host-only cookies per synthetic origin — ZERO cross-test bleed.
// - Eliminates per-test OS Renderer process spawns and shares warm V8/Blink JIT code inside
//   the K renderer processes (measured ~3.9x throughput over Stock Playwright on 2 vCPUs).
// - Transparently maps `page.goto()`, `page.url()`, `toHaveURL()`, `context.route()`,
//   `context.cookies()`, and `context.pages()` so unmodified Playwright tests work drop-in.
// - Automatically falls back to standard isolated `browser.newContext()` for tests using
//   `trace`, `recordVideo`, `recordHar`, `storageState`, or custom
//   context-level permission/header/proxy overrides.

const { sharedAssetProxy } = require('./assetCache.js');
const { workerStorage, sharedBrowserPool, packedProfiles } = require('./asyncContext.js');
const { isDeepStrictEqual } = require('node:util');
const { parsePackConfigFromEnv } = require('./configLoader.js');

/** @type {WeakMap<Context, Map<string, {remaining:number, ready:Promise<void>}>>} */
const warmups = new WeakMap();

/**
 * One discovery load, then two shared-URL loads for Chromium's heat check.
 * Never replay a navigation or hold a test indefinitely on another test's load.
 * @template T
 * @param {Context} context @param {string} url @param {() => Promise<T>} navigate
 */
async function warmNavigation(context, url, navigate) {
  const gates = warmups.get(context);
  if (!gates || !/^https?:/.test(url)) return navigate();
  const { origin: key, pathname } = new URL(url);
  if (pathname.startsWith('/api/')) return navigate();
  let gate = gates.get(key);
  if (!gate) {
    gate = { remaining: 3, ready: Promise.resolve() };
    gates.set(key, gate);
  }
  const previous = gate.ready;
  if (!gate.remaining) {
    await previous;
    return navigate();
  }
  const remaining = --gate.remaining;
  /** @type {() => void} */
  let release = () => {};
  gate.ready = new Promise(resolve => { release = resolve; });
  await previous;
  const timer = setTimeout(release, 2500);
  try {
    return await navigate();
  } finally {
    clearTimeout(timer);
    // CodeCacheHost writes are asynchronous even after the load event.
    // A 1.4 MB xyflow module still missed every W=64 load at 100 ms.
    // Keep the generating document alive: immediate teardown can cancel
    // Blink's posted ProduceCacheModuleTreeTopLevel task.
    if (remaining < 2) await new Promise(resolve => setTimeout(resolve, remaining ? 100 : 400));
    release();
  }
}

const DISQUALIFYING_KEYS = new Set([
  'recordVideo',
  'recordHar',
  'storageState',
  'clientCertificates',
  'proxy',
  'logger',
  'httpCredentials',
  'geolocation',
]);

/**
 * @param {Pattern} pattern
 * @param {string} targetText
 */
function matchesIsolatePattern(pattern, targetText) {
  if (!targetText)
    return false;
  if (typeof pattern === 'string') {
    if (pattern.includes('*')) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*');
      return new RegExp(escaped, 'i').test(targetText);
    }
    return targetText.toLowerCase().includes(pattern.toLowerCase());
  }
  if (pattern && typeof pattern === 'object' && '__re' in pattern && typeof pattern.__re === 'string') {
    try {
      return new RegExp(pattern.__re, pattern.flags || '').test(targetText);
    } catch {
      return false;
    }
  }
  if (pattern instanceof RegExp)
    return pattern.test(targetText);
  return false;
}

/**
 * @param {TestInfo} testInfo
 * @param {PackConfig} packConfig
 */
function isTestExplicitlyIsolated(testInfo, packConfig) {
  const patterns = packConfig && Array.isArray(packConfig.isolateTests) ? packConfig.isolateTests : [];
  if (patterns.length === 0 || !testInfo)
    return false;
  const filePath = String(testInfo.file || '').replace(/\\/g, '/');
  const fullTitle = Array.isArray(testInfo.titlePath)
    ? testInfo.titlePath.join(' › ')
    : String(testInfo.title || '');
  for (const pat of patterns) {
    if (matchesIsolatePattern(pat, filePath) || matchesIsolatePattern(pat, fullTitle))
      return true;
  }
  return false;
}

/**
 * @param {string} browserName
 * @param {ContextOptions} options
 * @param {boolean} captureVideo
 * @param {boolean} traceActive
 * @param {TestInfo} testInfo
 */
function evaluatePackEligibility(browserName, options, captureVideo, traceActive, testInfo, packConfig = parsePackConfigFromEnv(process.env)) {
  if (process.env.MILLWRIGHT_PACK_RENDERERS !== '1')
    return { eligible: false, reason: 'disabled' };
  if (isTestExplicitlyIsolated(testInfo, packConfig))
    return { eligible: false, reason: 'isolateTests' };
  if (browserName !== 'chromium')
    return { eligible: false, reason: `browser:${browserName}` };
  if (captureVideo)
    return { eligible: false, reason: 'recordVideo' };
  if (traceActive)
    return { eligible: false, reason: 'trace' };
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (DISQUALIFYING_KEYS.has(key) && Reflect.get(options, key) !== undefined && Reflect.get(options, key) !== null)
        return { eligible: false, reason: `option:${key}` };
    }
    if (options.offline === true)
      return { eligible: false, reason: 'option:offline' };
    if (Array.isArray(options.permissions) && options.permissions.length > 0)
      return { eligible: false, reason: 'option:permissions' };
    if (options.extraHTTPHeaders && Object.keys(options.extraHTTPHeaders).length > 0)
      return { eligible: false, reason: 'option:extraHTTPHeaders' };
    if (options.baseURL && typeof options.baseURL === 'string' && !/^https?:\/\//.test(options.baseURL))
      return { eligible: false, reason: 'non-http-baseURL' };
  }
  return { eligible: true, reason: null };
}

/**
 * @param {string} browserName
 * @param {ContextOptions} options
 * @param {boolean} captureVideo
 * @param {boolean} traceActive
 * @param {TestInfo} testInfo
 */
function canPackContext(browserName, options, captureVideo, traceActive, testInfo) {
  return evaluatePackEligibility(browserName, options, captureVideo, traceActive, testInfo).eligible;
}

/** @param {ContextOptions} options */
function sharedBucketSignature(options) {
  if (!options || typeof options !== 'object')
    return '{}';
  /** @type {Record<string, unknown>} */
  const clean = {};
  for (const k of Object.keys(options).sort()) {
    if (k === 'baseURL')
      continue;
    const v = Reflect.get(options, k);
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

// @provenance rule: rule_mw_sharded_syn_origin_isolation
/**
 * @param {number} slotId
 * @param {number} originIdx
 * @param {string} portSuffix
 */
function buildSyntheticHostName(slotId, originIdx, portSuffix) {
  const bridge = globalThis.__MILLWRIGHT_HOST_BRIDGE__;
  if (bridge) {
    return `h${bridge.hostId}g${bridge.hostGen}-t${slotId}-o${originIdx}.localhost${portSuffix}`;
  }
  return `t${slotId}-o${originIdx}.localhost${portSuffix}`;
}

class PackedContextSession {
  /**
   * @param {number} slotId
   * @param {Context & {_options?: ContextOptions}} sharedContext
   * @param {string | null} baseURL
   * @param {TestInfo} testInfo
   */
  constructor(slotId, sharedContext, baseURL, testInfo) {
    this.slotId = slotId;
    this.sharedContext = sharedContext;
    /** @type {Context | null} */
    this.facade = null;
    this.baseURL = baseURL || null;
    this.testInfo = testInfo || null;
    /** @type {Set<Page>} */
    this.ownedPages = new Set();
    // Monotonic per-slot origin counter so multiple real origins on the same port
    // (e.g. http://localhost:3000 and http://127.0.0.1:3000) get distinct 1-to-1 aliases.
    this._originSeq = 0;
    // realOrigin -> { syntheticOrigin, syntheticHost, realHost, realOrigin }
    this.realToSyn = new Map();
    // syntheticOrigin -> realOrigin
    this.synToReal = new Map();
    /** @type {{url: RouteArgs[0], handler: RouteArgs[1], options?: RouteArgs[2]}[]} */
    this.routes = [];
    /** @type {{script: Parameters<Page['addInitScript']>[0], arg?: unknown}[]} */
    this.initScripts = [];
    /** @type {Map<string, (page: Page) => Promise<import('playwright').Disposable>>} */
    this.bindings = new Map();
    /** @type {number | undefined} */
    this.defaultTimeout = undefined;
    /** @type {number | undefined} */
    this.defaultNavigationTimeout = undefined;
    this.closed = false;
  }

  /** @param {string} rawUrl */
  toSyntheticUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl)
      return rawUrl;
    if (rawUrl.startsWith('about:') || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:'))
      return rawUrl;
    let parsed;
    try {
      parsed = this.baseURL ? new URL(rawUrl, this.baseURL) : new URL(rawUrl);
    } catch {
      return rawUrl;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return rawUrl;
    if (/^(?:h\d+g\d+-)?t\d+(?:-o\d+)?\.localhost$/i.test(parsed.hostname))
      return parsed.href;

    const realOrigin = parsed.origin;
    let rec = this.realToSyn.get(realOrigin);
    if (!rec) {
      const originIdx = this._originSeq++;
      const portSuffix = parsed.port ? `:${parsed.port}` : '';
      const syntheticHost = buildSyntheticHostName(this.slotId, originIdx, portSuffix);
      const syntheticOrigin = `${parsed.protocol}//${syntheticHost}`;
      const bridge = globalThis.__MILLWRIGHT_HOST_BRIDGE__;
      let readyPromise = null;
      if (bridge) {
        readyPromise = bridge.registerSyntheticOriginAsync(syntheticHost, realOrigin);
      } else {
        sharedAssetProxy.registerSyntheticOrigin(syntheticHost, realOrigin);
      }
      rec = { syntheticOrigin, syntheticHost, realHost: parsed.host, realOrigin, readyPromise };
      this.realToSyn.set(realOrigin, rec);
      this.synToReal.set(syntheticOrigin, realOrigin);
    }
    return `${rec.syntheticOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  /** @param {string} rawUrl */
  async ensureSyntheticUrl(rawUrl) {
    const mapped = this.toSyntheticUrl(rawUrl);
    if (typeof rawUrl !== 'string' || !rawUrl)
      return mapped;
    let parsed;
    try {
      parsed = this.baseURL ? new URL(rawUrl, this.baseURL) : new URL(rawUrl);
    } catch {
      return mapped;
    }
    const rec = this.realToSyn.get(parsed.origin);
    if (rec && rec.readyPromise) {
      await rec.readyPromise;
      rec.readyPromise = null;
    }
    return mapped;
  }

  /** @param {string} rawUrl */
  toRealUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl)
      return rawUrl;
    for (const [synOrigin, realOrigin] of this.synToReal.entries()) {
      if (rawUrl === synOrigin || rawUrl.startsWith(`${synOrigin}/`) || rawUrl.startsWith(`${synOrigin}?`) || rawUrl.startsWith(`${synOrigin}#`)) {
        return realOrigin + rawUrl.slice(synOrigin.length);
      }
    }
    return rawUrl;
  }

  /**
   * @template {{url(): string, __mwUrlWrapped?: boolean} | null} T
   * @param {T} obj
   * @returns {T}
   */
  _wrapUrlAccessor(obj) {
    if (!obj || typeof obj.url !== 'function' || obj.__mwUrlWrapped)
      return obj;
    obj.__mwUrlWrapped = true;
    const orig = obj.url.bind(obj);
    obj.url = () => this.toRealUrl(orig());
    return obj;
  }

  /** @param {Frame & {__mwPackedWrapped?: boolean, _expect?: FrameExpect}} frame */
  _wrapFrame(frame) {
    if (!frame || frame.__mwPackedWrapped)
      return frame;
    frame.__mwPackedWrapped = true;
    const origFrameUrl = frame.url.bind(frame);
    frame.url = () => this.toRealUrl(origFrameUrl());
    const origFrameGoto = frame.goto.bind(frame);
    frame.goto = async (url, options) => {
      const resp = await origFrameGoto(await this.ensureSyntheticUrl(url), options);
      return this._wrapUrlAccessor(resp);
    };
    if (typeof frame._expect === 'function') {
      const origExpect = frame._expect.bind(frame);
      frame._expect = async (expression, options) => {
        if (expression === 'to.have.url' && options && Array.isArray(options.expectedText)) {
          const mapped = {
            ...options,
            expectedText: options.expectedText.map((item) => {
              if (item && typeof item.string === 'string') {
                return { ...item, string: this.toSyntheticUrl(item.string) };
              }
              return item;
            }),
          };
          const res = await origExpect(expression, mapped);
          if (res && typeof res.received === 'string') {
            return { ...res, received: this.toRealUrl(res.received) };
          }
          return res;
        }
        return await origExpect(expression, options);
      };
    }
    return frame;
  }

  // @provenance rule: rule_mw_packed_glob

  /**
   * @function wrapPage
   * @param {Page} page
   */
  wrapPage(page) {
    if (!page || this.ownedPages.has(page))
      return page;
    this.ownedPages.add(page);
    page.once('close', () => {
      this.ownedPages.delete(page);
    });

    const origGoto = page.goto.bind(page);
    page.goto = async (url, options) => {
      const target = await this.ensureSyntheticUrl(url);
      const resp = await warmNavigation(this.sharedContext, this.toRealUrl(target), () => origGoto(target, options));
      return this._wrapUrlAccessor(resp);
    };

    if (typeof page.waitForURL === 'function') {
      const origWaitForURL = page.waitForURL.bind(page);
      page.waitForURL = (url, options) => {
        // Like Playwright, leave leading globs independent of baseURL. They
        // match both the real frame.url() and synthetic navigation events.
        const mapped = typeof url === 'string' && !url.startsWith('*') ? this.toSyntheticUrl(url) : url;
        return origWaitForURL(mapped, options);
      };
    }

    // Ensure page.context() returns the test-scoped PackedContextFacade, never raw sharedContext
    const facade = this.facade;
    if (facade) {
      page.context = () => facade;
    }

    const origUrl = page.url.bind(page);
    page.url = () => this.toRealUrl(origUrl());

    this._wrapFrame(page.mainFrame());
    page.on('frameattached', (f) => this._wrapFrame(f));
    page.on('request', (req) => this._wrapUrlAccessor(req));
    page.on('response', (res) => {
      this._wrapUrlAccessor(res);
      try { this._wrapUrlAccessor(res.request()); } catch {}
    });

    // Apply any context-level timeouts synchronously; routes & init scripts are awaited in newPage()
    if (this.defaultTimeout !== undefined)
      page.setDefaultTimeout(this.defaultTimeout);
    if (this.defaultNavigationTimeout !== undefined)
      page.setDefaultNavigationTimeout(this.defaultNavigationTimeout);

    return page;
  }

  async newPage() {
    const page = await workerStorage.exit(() => this.sharedContext.newPage());
    this.wrapPage(page);
    for (const install of this.bindings.values()) await install(page);
    if (this.initScripts.length > 0) {
      for (const s of this.initScripts) {
        await page.addInitScript(s.script, s.arg).catch(() => {});
      }
      // Execute registered context init scripts on the initial about:blank document so
      // tests using page.setContent() without page.goto() see them identically to stock Playwright.
      await page.goto('about:blank').catch(() => {});
    }
    for (const r of this.routes) {
      await page.route(r.url, r.handler, r.options).catch(() => {});
    }
    return page;
  }

  async close() {
    if (this.closed)
      return;
    this.closed = true;

    const pages = Array.from(this.ownedPages);
    this.ownedPages.clear();

    // Best-effort clear synthetic-origin cookies/storage if any origin was visited so
    // shared BrowserContext memory stays flat across long test suites.
    const origins = Array.from(this.synToReal.keys());
    if (origins.length > 0 && pages.length > 0 && !pages[0].isClosed()) {
      let cdp = null;
      try {
        cdp = await workerStorage.exit(() => this.sharedContext.newCDPSession(pages[0]));
        for (const origin of origins) {
          await cdp.send('Storage.clearDataForOrigin', {
            origin,
            storageTypes: 'cookies,local_storage,websql,indexeddb,cache_storage,service_workers',
          }).catch(() => {});
        }
      } catch {
        // Ignore cleanup errors if browser/page already closed
      } finally {
        if (cdp) await cdp.detach().catch(() => {});
      }
    }

    for (const p of pages) {
      if (!p.isClosed()) {
        await p.close().catch(() => {});
      }
    }

    const bridge = globalThis.__MILLWRIGHT_HOST_BRIDGE__;
    for (const rec of this.realToSyn.values()) {
      if (bridge) bridge.unregisterSyntheticOrigin(rec.syntheticHost);
      else sharedAssetProxy.unregisterSyntheticOrigin(rec.syntheticHost);
    }
    this.realToSyn.clear();
    this.synToReal.clear();
    this.routes.length = 0;
  }
}

/** @param {PackedContextSession} session */
// @provenance rule: rule_mw_packed_facade
function createPackedContextFacade(session) {
  const shared = session.sharedContext;
  const facadeOptions = { ...(shared._options || {}), ...(session.baseURL ? { baseURL: session.baseURL } : {}) };
  let ownerTestInfo = session.testInfo;
  /** @type {Page | null} */
  let warmPage = null;
  const events = new (require('node:events').EventEmitter)();

  /** @param {string} url */
  function cookieUrl(url) {
    const mapped = session.toSyntheticUrl(url);
    if (!session.synToReal.has(new URL(mapped).origin))
      throw new Error('[millwright] Unscoped cookies require packRenderers.isolateTests');
    return mapped;
  }

  // Never use the shared context as the Proxy target: writes and reflection
  // must not expose shared state or newly added Playwright methods.
  /** @type {Context} */
  const facade = new Proxy(Object.create(null), {
    get(local, prop) {
      if (prop === '__bwPackedSession') return true;
      if (prop === '__bwOwnerTestInfo') return ownerTestInfo;
      if (prop === '__bwWarmPage') return warmPage;
      if (prop === '_options') return facadeOptions;
      if (prop === 'newPage') return async () => {
        const page = await session.newPage();
        events.emit('page', page);
        return page;
      };
      if (prop === 'pages') return () => Array.from(session.ownedPages);
      if (prop === 'close') return async () => {
        if (session.closed) return;
        await session.close();
        events.emit('close', facade);
        events.removeAllListeners();
      };
      if (prop === 'setDefaultTimeout') {
        return /** @type {Context['setDefaultTimeout']} */ ((timeout) => {
          session.defaultTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultTimeout(timeout);
        });
      }
      if (prop === 'setDefaultNavigationTimeout') {
        return /** @type {Context['setDefaultNavigationTimeout']} */ ((timeout) => {
          session.defaultNavigationTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultNavigationTimeout(timeout);
        });
      }
      if (prop === 'addInitScript') {
        return /** @type {(...args: Parameters<Page['addInitScript']>) => Promise<void>} */ (async (script, arg) => {
          session.initScripts.push({ script, arg });
          await Promise.all(Array.from(session.ownedPages).map(p => p.addInitScript(script, arg).catch(() => {})));
        });
      }
      if (prop === 'exposeFunction' || prop === 'exposeBinding') {
        return /** @type {(name: string, callback: (...args: unknown[]) => unknown) => Promise<void>} */ (async (name, callback) => {
          if (session.bindings.has(name)) throw new Error(`Binding already registered: ${name}`);
          /** @type {(page: Page) => Promise<import('playwright').Disposable>} */
          const install = prop === 'exposeFunction'
            ? page => page.exposeFunction(name, callback)
            : page => page.exposeBinding(name, (source, ...args) => callback({ ...source, context: facade }, ...args));
          session.bindings.set(name, install);
          await Promise.all(Array.from(session.ownedPages, install));
        });
      }
      if (prop === 'route') {
        return /** @type {(...args: RouteArgs) => Promise<void>} */ (async (url, handler, options) => {
          session.routes.push({ url, handler, options });
          await Promise.all(Array.from(session.ownedPages).map(p => p.route(url, handler, options).catch(() => {})));
        });
      }
      if (prop === 'unroute') {
        return /** @type {Context['unroute']} */ (async (url, handler) => {
          session.routes = session.routes.filter(r => r.url !== url || (handler && r.handler !== handler));
          await Promise.all(Array.from(session.ownedPages).map(p => p.unroute(url, handler).catch(() => {})));
        });
      }
      if (prop === 'unrouteAll') {
        return /** @type {Context['unrouteAll']} */ (async (opts) => {
          session.routes.length = 0;
          await Promise.all(Array.from(session.ownedPages).map(p => p.unrouteAll(opts).catch(() => {})));
        });
      }
      if (prop === 'cookies') {
        return /** @type {Context['cookies']} */ (async (urls) => {
          if (urls) {
            const list = Array.isArray(urls) ? urls : [urls];
            return list.length ? shared.cookies(list.map(cookieUrl)) : [];
          }
          const origins = Array.from(session.synToReal.keys());
          if (origins.length === 0)
            return [];
          return await shared.cookies(origins);
        });
      }
      if (prop === 'addCookies') {
        return /** @type {Context['addCookies']} */ (async (cookies) => {
          const rewritten = (cookies || []).map((c) => {
            if (c.url && !c.domain) {
              return { ...c, url: cookieUrl(c.url) };
            }
            if (!c.url && c.domain && session.baseURL) {
              try {
                const bu = new URL(session.baseURL);
                const cleanDom = String(c.domain).replace(/^\./, '').toLowerCase();
                if (cleanDom === bu.hostname.toLowerCase()) {
                  // Ensure synthetic origin is registered for baseURL and bind cookie to synthetic host
                  const synUrl = cookieUrl(session.baseURL);
                  const su = new URL(synUrl);
                  return { ...c, domain: su.hostname };
                }
              } catch {}
            }
            throw new Error('[millwright] Unscoped cookies require packRenderers.isolateTests');
          });
          return await shared.addCookies(rewritten);
        });
      }
      if (prop === 'clearCookies') {
        return async () => {
          const origins = Array.from(session.synToReal.keys());
          for (const o of origins) {
            const u = new URL(o);
            await shared.clearCookies({ domain: u.hostname }).catch(() => {});
          }
        };
      }
      // Playwright emits frame and load events via page.context().
      if (prop === 'emit') return events.emit.bind(events);
      if (prop === 'on' || prop === 'once' || prop === 'off' || prop === 'removeListener' || prop === 'removeAllListeners') {
        return /** @type {(event: string, listener: (...args: unknown[]) => void) => Context} */ ((event, listener) => {
          events[prop](event, listener);
          return facade;
        });
      }
      if (prop === 'isClosed') return () => session.closed;
      if (prop === 'browser') return () => shared.browser();
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop.startsWith('__bw')) return local[prop];
      if (prop in shared || prop === 'setHTTPCredentials')
        throw new Error(`[millwright] context.${prop} cannot be isolated with --pack-renderers; add this test to packRenderers.isolateTests or use --no-pack-renderers`);
      return undefined;
    },
    set(target, prop, value) {
      if (prop === '__bwOwnerTestInfo') { ownerTestInfo = value; return true; }
      if (prop === '__bwWarmPage') { warmPage = value; return true; }
      return typeof prop === 'string' && prop.startsWith('__bw') && Reflect.set(target, prop, value);
    },
  });
  session.facade = facade;
  return facade;
}

class PackedRendererPool {
  constructor() {
    /** @type {WeakMap<Browser, Map<string, Promise<Context>>>} */
    this._sharedContexts = new WeakMap();
    this._allContexts = new Set();
    this._seq = 0;
    this._stats = { packed: 0, isolated: 0, reasons: new Map() };

    sharedBrowserPool.onDisconnect((browser) => {
      this._sharedContexts.delete(browser);
    });
  }

  isEnabled() {
    return process.env.MILLWRIGHT_PACK_RENDERERS === '1';
  }

  /** @param {string} reason */
  _recordFallback(reason) {
    this._stats.isolated++;
    this._stats.reasons.set(reason, (this._stats.reasons.get(reason) || 0) + 1);
  }

  getStats() {
    return {
      packed: this._stats.packed,
      isolated: this._stats.isolated,
      reasons: Object.fromEntries(this._stats.reasons.entries()),
      router: sharedAssetProxy.getRouterDiagnostics(),
    };
  }

  /**
   * @param {Browser} browser
   * @param {string} bucketSig
   * @param {ContextOptions} sharedOpts
   */
  // @provenance rule: rule_mw_packed_profile
  async _getSharedContext(browser, bucketSig, sharedOpts) {
    let bySig = this._sharedContexts.get(browser);
    if (!bySig) {
      bySig = new Map();
      this._sharedContexts.set(browser, bySig);
    }
    const ctxPromise = singleFlight(bySig, bucketSig, () => {
      const profile = packedProfiles.get(browser);
      // A persistent context is created at launch. Never silently drop context overrides.
      const defaults = profile && profile.options.userAgent === sharedOpts.userAgent &&
        profile.options.deviceScaleFactor === sharedOpts.deviceScaleFactor &&
        Object.entries(sharedOpts).every(([key, value]) =>
        value === undefined || isDeepStrictEqual(value, Reflect.get(profile.options, key)));
      if (defaults) packedProfiles.delete(browser);
      return workerStorage.exit(() => defaults ? Promise.resolve(profile.context) : browser.newContext(sharedOpts)).then((ctx) => {
        this._allContexts.add(ctx);
        ctx.once('close', () => {
          this._allContexts.delete(ctx);
          if (bySig.get(bucketSig) === ctxPromise)
            bySig.delete(bucketSig);
        });
        if (defaults && process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1') {
          warmups.set(ctx, new Map());
          const count = Number(process.env.MILLWRIGHT_RENDERER_LIMIT || 4);
          // Keep an unowned blank target in each renderer even between waves.
          return Promise.all(Array.from({ length: count - ctx.pages().length }, () => ctx.newPage())).then(() => ctx);
        }
        return ctx;
      });
    });
    return await ctxPromise;
  }

  /**
   * @param {Browser} browser
   * @param {string} browserName
   * @param {ContextOptions} combinedContextOptions
   * @param {boolean} captureVideo
   * @param {boolean} traceActive
   * @param {TestInfo} testInfo
   */
  // @provenance rule: rule_mw_pack_renderers_origin_isolation
  async acquire(browser, browserName, combinedContextOptions, captureVideo, traceActive, testInfo) {
    const check = evaluatePackEligibility(browserName, combinedContextOptions, captureVideo, traceActive, testInfo);
    if (!check.eligible) {
      if (check.reason !== 'disabled')
        this._recordFallback(check.reason ?? 'unknown');
      return null;
    }
    if (!browser || !browser.isConnected?.()) {
      this._recordFallback('browser-disconnected');
      return null;
    }

    const bucketSig = sharedBucketSignature(combinedContextOptions);
    if (!bucketSig) {
      this._recordFallback('unhashable-options');
      return null;
    }

    if (!process.env.MILLWRIGHT_SHARED_PROXY_URL) {
      await sharedAssetProxy.ensureStarted();
    }
    const sharedOpts = { ...(combinedContextOptions || {}) };
    const testBaseURL = sharedOpts.baseURL || null;
    delete sharedOpts.baseURL;

    const sharedContext = await this._getSharedContext(browser, bucketSig, sharedOpts);
    const slotId = ++this._seq;
    this._stats.packed++;
    const session = new PackedContextSession(slotId, sharedContext, testBaseURL, testInfo);
    if (testBaseURL) {
      await session.ensureSyntheticUrl(testBaseURL);
    }
    return createPackedContextFacade(session);
  }

  async closeAll() {
    if (!globalThis.__MILLWRIGHT_HOST_BRIDGE__) {
      const total = this._stats.packed + this._stats.isolated;
      const routerDiag = sharedAssetProxy.getRouterDiagnostics();
      const mismatchEntries = Object.entries(routerDiag.passthroughOriginMismatches || {});
      if (this.isEnabled() && total > 0 && (this._stats.isolated > 0 || mismatchEntries.length > 0)) {
        const reasonParts = Array.from(this._stats.reasons.entries()).map(([k, v]) => `${k}=${v}`).join(', ');
        const suffix = reasonParts ? ` (${reasonParts})` : '';
        console.error(`[millwright] pack-renderers: ${this._stats.packed}/${total} packed, ${this._stats.isolated}/${total} native-isolated${suffix}`);
        if (mismatchEntries.length > 0) {
          const list = mismatchEntries.map(([orig, count]) => `${orig} (${count}x)`).join(', ');
          console.error(`[millwright] pack-renderers warning: passthrough origin(s) emitted real-origin Location headers: ${list}. Configure packRenderers.originMode: "rewrite" or add matching tests to packRenderers.isolateTests.`);
        }
      }
    }
    const list = Array.from(this._allContexts);
    this._allContexts.clear();
    await Promise.all(list.map(c => c.close().catch(() => {})));
  }
}

const packedRendererPool = new PackedRendererPool();

module.exports = {
  PackedRendererPool,
  packedRendererPool,
  canPackContext,
  evaluatePackEligibility,
};
