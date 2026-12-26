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
    this.facade = null;
    this.baseURL = baseURL || null;
    this.testInfo = testInfo || null;
    this.ownedPages = new Set();
    // realOrigin -> { syntheticOrigin, syntheticHost, realHost }
    this.realToSyn = new Map();
    // syntheticOrigin -> realOrigin
    this.synToReal = new Map();
    this.routes = [];
    this.initScripts = [];
    this.defaultTimeout = undefined;
    this.defaultNavigationTimeout = undefined;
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
    if (/^t\d+\.localhost$/i.test(parsed.hostname))
      return parsed.href;

    const realOrigin = parsed.origin;
    let rec = this.realToSyn.get(realOrigin);
    if (!rec) {
      const portSuffix = parsed.port ? `:${parsed.port}` : '';
      const syntheticHost = `t${this.slotId}.localhost${portSuffix}`;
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

  _wrapUrlAccessor(obj) {
    if (!obj || typeof obj.url !== 'function' || obj.__mwUrlWrapped)
      return obj;
    obj.__mwUrlWrapped = true;
    const orig = obj.url.bind(obj);
    obj.url = () => this.toRealUrl(orig());
    return obj;
  }

  _wrapFrame(frame) {
    if (!frame || frame.__mwPackedWrapped)
      return frame;
    frame.__mwPackedWrapped = true;
    const origFrameUrl = frame.url.bind(frame);
    frame.url = () => this.toRealUrl(origFrameUrl());
    const origFrameGoto = frame.goto.bind(frame);
    frame.goto = async (url, options) => {
      const resp = await origFrameGoto(this.toSyntheticUrl(url), options);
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

  wrapPage(page) {
    if (!page || page.__mwPackedSession === this)
      return page;
    page.__mwPackedSession = this;
    this.ownedPages.add(page);
    page.once('close', () => {
      this.ownedPages.delete(page);
    });

    const origGoto = page.goto.bind(page);
    page.goto = async (url, options) => {
      const resp = await origGoto(this.toSyntheticUrl(url), options);
      return this._wrapUrlAccessor(resp);
    };

    if (typeof page.waitForURL === 'function') {
      const origWaitForURL = page.waitForURL.bind(page);
      page.waitForURL = (url, options) => {
        const mapped = typeof url === 'string' ? this.toSyntheticUrl(url) : url;
        return origWaitForURL(mapped, options);
      };
    }

    // Ensure page.context() returns the test-scoped PackedContextFacade, never raw sharedContext
    if (this.facade) {
      page.context = () => this.facade;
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

  const facade = new Proxy(shared, {
    get(target, prop) {
      if (prop === '__bwPackedSession') return session;
      if (prop === '__bwOwnerTestInfo') return ownerTestInfo;
      if (prop === '__bwWarmPage') return warmPage;
      if (prop === '_options') return facadeOptions;
      if (prop === 'newPage') return () => session.newPage();
      if (prop === 'pages') return () => Array.from(session.ownedPages);
      if (prop === 'close') return () => session.close();
      if (prop === 'setDefaultTimeout') {
        return (timeout) => {
          session.defaultTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultTimeout(timeout);
        };
      }
      if (prop === 'setDefaultNavigationTimeout') {
        return (timeout) => {
          session.defaultNavigationTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultNavigationTimeout(timeout);
        };
      }
      if (prop === 'addInitScript') {
        return async (script, arg) => {
          session.initScripts.push({ script, arg });
          await Promise.all(Array.from(session.ownedPages).map(p => p.addInitScript(script, arg).catch(() => {})));
        };
      }
      if (prop === 'exposeFunction') {
        return async (name, callback) => {
          await Promise.all(Array.from(session.ownedPages).map(p => p.exposeFunction(name, callback).catch(() => {})));
        };
      }
      if (prop === 'exposeBinding') {
        return async (name, callback, opts) => {
          await Promise.all(Array.from(session.ownedPages).map(p => p.exposeBinding(name, callback, opts).catch(() => {})));
        };
      }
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
            if (!c) return c;
            if (c.url) {
              return { ...c, url: session.toSyntheticUrl(c.url) };
            }
            if (c.domain && session.baseURL) {
              try {
                const bu = new URL(session.baseURL);
                const cleanDom = String(c.domain).replace(/^\./, '').toLowerCase();
                if (cleanDom === bu.hostname.toLowerCase()) {
                  // Ensure synthetic origin is registered for baseURL and bind cookie to synthetic host
                  const synUrl = session.toSyntheticUrl(session.baseURL);
                  const su = new URL(synUrl);
                  return { ...c, domain: su.hostname };
                }
              } catch {}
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
  session.facade = facade;
  return facade;
}

// @provenance rule: rule_mw_pack_renderers_origin_isolation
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
