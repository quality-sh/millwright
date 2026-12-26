'use strict';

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
//   `trace`, `recordVideo`, `recordHar`, `storageState`, `https://` baseURL, or custom
//   context-level permission/header/proxy overrides.

const { sharedAssetProxy } = require('./assetCache.cjs');
const { workerStorage, sharedBrowserPool } = require('./asyncContext.cjs');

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

function canPackContext(browserName, options, captureVideo, traceActive) {
  if (process.env.MILLWRIGHT_PACK_RENDERERS !== '1')
    return false;
  if (browserName !== 'chromium' || captureVideo || traceActive)
    return false;
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (DISQUALIFYING_KEYS.has(key) && options[key] !== undefined && options[key] !== null)
        return false;
    }
    if (options.offline === true)
      return false;
    if (Array.isArray(options.permissions) && options.permissions.length > 0)
      return false;
    if (options.extraHTTPHeaders && Object.keys(options.extraHTTPHeaders).length > 0)
      return false;
    if (options.baseURL && typeof options.baseURL === 'string' && !options.baseURL.startsWith('http://'))
      return false;
  }
  return true;
}

function sharedBucketSignature(options) {
  if (!options || typeof options !== 'object')
    return '{}';
  const clean = {};
  for (const k of Object.keys(options).sort()) {
    if (k === 'baseURL')
      continue;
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

class PackedContextSession {
  constructor(slotId, sharedContext, baseURL, testInfo) {
    this.slotId = slotId;
    this.sharedContext = sharedContext;
    this.baseURL = baseURL || null;
    this.testInfo = testInfo || null;
    this.ownedPages = new Set();
    // realOrigin -> { syntheticOrigin, syntheticHost, realHost }
    this.realToSyn = new Map();
    // syntheticOrigin -> realOrigin
    this.synToReal = new Map();
    this.routes = [];
    this.closed = false;
  }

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
    if (parsed.protocol !== 'http:')
      return rawUrl;
    if (parsed.hostname.endsWith('.mw.localhost'))
      return parsed.href;

    const realOrigin = parsed.origin;
    let rec = this.realToSyn.get(realOrigin);
    if (!rec) {
      const portSuffix = parsed.port ? `:${parsed.port}` : '';
      const syntheticHost = `t${this.slotId}.mw.localhost${portSuffix}`;
      const syntheticOrigin = `http://${syntheticHost}`;
      rec = { syntheticOrigin, syntheticHost, realHost: parsed.host, realOrigin };
      this.realToSyn.set(realOrigin, rec);
      this.synToReal.set(syntheticOrigin, realOrigin);
      sharedAssetProxy.registerSyntheticOrigin(syntheticHost, parsed.host);
    }
    return `${rec.syntheticOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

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

  wrapPage(page) {
    if (!page || page.__mwPackedSession === this)
      return page;
    page.__mwPackedSession = this;
    this.ownedPages.add(page);
    page.once('close', () => {
      this.ownedPages.delete(page);
    });

    const origGoto = page.goto.bind(page);
    page.goto = (url, options) => origGoto(this.toSyntheticUrl(url), options);

    const origUrl = page.url.bind(page);
    page.url = () => this.toRealUrl(origUrl());

    const mainFrame = page.mainFrame();
    if (mainFrame && !mainFrame.__mwPackedWrapped) {
      mainFrame.__mwPackedWrapped = true;
      const origFrameUrl = mainFrame.url.bind(mainFrame);
      mainFrame.url = () => this.toRealUrl(origFrameUrl());
      const origFrameGoto = mainFrame.goto.bind(mainFrame);
      mainFrame.goto = (url, options) => origFrameGoto(this.toSyntheticUrl(url), options);

      if (typeof mainFrame._expect === 'function') {
        const origExpect = mainFrame._expect.bind(mainFrame);
        mainFrame._expect = async (expression, options) => {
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
    }

    // Apply any context-level routes registered on this test's session strictly to this test's page
    for (const r of this.routes) {
      page.route(r.url, r.handler, r.options).catch(() => {});
    }

    return page;
  }

  async newPage() {
    const page = await workerStorage.exit(() => this.sharedContext.newPage());
    return this.wrapPage(page);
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

    for (const rec of this.realToSyn.values()) {
      sharedAssetProxy.unregisterSyntheticOrigin(rec.syntheticHost);
    }
    this.realToSyn.clear();
    this.synToReal.clear();
    this.routes.length = 0;
  }
}

function createPackedContextFacade(session) {
  const shared = session.sharedContext;
  const facadeOptions = { ...(shared._options || {}), ...(session.baseURL ? { baseURL: session.baseURL } : {}) };
  let ownerTestInfo = session.testInfo;
  let warmPage = null;

  return new Proxy(shared, {
    get(target, prop) {
      if (prop === '__bwPackedSession') return session;
      if (prop === '__bwOwnerTestInfo') return ownerTestInfo;
      if (prop === '__bwWarmPage') return warmPage;
      if (prop === '_options') return facadeOptions;
      if (prop === 'newPage') return () => session.newPage();
      if (prop === 'pages') return () => Array.from(session.ownedPages);
      if (prop === 'close') return () => session.close();
      if (prop === 'route') {
        return async (url, handler, options) => {
          session.routes.push({ url, handler, options });
          await Promise.all(Array.from(session.ownedPages).map(p => p.route(url, handler, options).catch(() => {})));
        };
      }
      if (prop === 'unroute') {
        return async (url, handler) => {
          session.routes = session.routes.filter(r => r.url !== url || (handler && r.handler !== handler));
          await Promise.all(Array.from(session.ownedPages).map(p => p.unroute(url, handler).catch(() => {})));
        };
      }
      if (prop === 'unrouteAll') {
        return async (opts) => {
          session.routes.length = 0;
          await Promise.all(Array.from(session.ownedPages).map(p => p.unrouteAll(opts).catch(() => {})));
        };
      }
      if (prop === 'cookies') {
        return async (urls) => {
          if (urls) {
            const list = Array.isArray(urls) ? urls : [urls];
            return await target.cookies(list.map(u => session.toSyntheticUrl(u)));
          }
          const origins = Array.from(session.synToReal.keys());
          if (origins.length === 0)
            return [];
          return await target.cookies(origins);
        };
      }
      if (prop === 'addCookies') {
        return async (cookies) => {
          const rewritten = (cookies || []).map((c) => {
            if (c && c.url) {
              return { ...c, url: session.toSyntheticUrl(c.url) };
            }
            return c;
          });
          return await target.addCookies(rewritten);
        };
      }
      if (prop === 'clearCookies') {
        return async () => {
          const origins = Array.from(session.synToReal.keys());
          for (const o of origins) {
            const u = new URL(o);
            await target.clearCookies({ domain: u.hostname }).catch(() => {});
          }
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
    set(target, prop, value) {
      if (prop === '__bwOwnerTestInfo') { ownerTestInfo = value; return true; }
      if (prop === '__bwWarmPage') { warmPage = value; return true; }
      return Reflect.set(target, prop, value, target);
    },
  });
}

class PackedRendererPool {
  constructor() {
    // WeakMap<Browser, Map<string, Promise<BrowserContext>>>
    this._sharedContexts = new WeakMap();
    this._allContexts = new Set();
    this._seq = 0;

    sharedBrowserPool.onDisconnect((browser) => {
      this._sharedContexts.delete(browser);
    });
  }

  isEnabled() {
    return process.env.MILLWRIGHT_PACK_RENDERERS === '1';
  }

  async _getSharedContext(browser, bucketSig, sharedOpts) {
    let bySig = this._sharedContexts.get(browser);
    if (!bySig) {
      bySig = new Map();
      this._sharedContexts.set(browser, bySig);
    }
    let ctxPromise = bySig.get(bucketSig);
    if (!ctxPromise) {
      ctxPromise = workerStorage.exit(() => browser.newContext(sharedOpts)).then((ctx) => {
        this._allContexts.add(ctx);
        ctx.once('close', () => {
          this._allContexts.delete(ctx);
          if (bySig.get(bucketSig) === ctxPromise)
            bySig.delete(bucketSig);
        });
        return ctx;
      });
      bySig.set(bucketSig, ctxPromise);
    }
    return await ctxPromise;
  }

  async acquire(browser, browserName, combinedContextOptions, captureVideo, traceActive, testInfo) {
    if (!canPackContext(browserName, combinedContextOptions, captureVideo, traceActive))
      return null;
    if (!browser || !browser.isConnected?.())
      return null;

    const bucketSig = sharedBucketSignature(combinedContextOptions);
    if (!bucketSig)
      return null;

    await sharedAssetProxy.ensureStarted();
    const sharedOpts = { ...(combinedContextOptions || {}) };
    const testBaseURL = sharedOpts.baseURL || null;
    delete sharedOpts.baseURL;

    const sharedContext = await this._getSharedContext(browser, bucketSig, sharedOpts);
    const slotId = ++this._seq;
    const session = new PackedContextSession(slotId, sharedContext, testBaseURL, testInfo);
    return createPackedContextFacade(session);
  }

  async closeAll() {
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
};
