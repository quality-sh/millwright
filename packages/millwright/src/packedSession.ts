import type { BrowserContext as Context, BrowserContextOptions as ContextOptions, Page, Frame } from 'playwright';
import type { TestInfo } from '@playwright/test';
import { sharedAssetProxy } from './assetCache.js';
import { workerStorage } from './asyncContext.js';
import { warmNavigation } from './packedNavigation.js';

type RouteArgs = Parameters<Page['route']>;
type ExpectOptions = {expectedText?: {string?: string}[]};
type FrameExpect = (expression: string, options: ExpectOptions) => Promise<{received?: unknown}>;

// @provenance rule: rule_mw_sharded_syn_origin_isolation
function buildSyntheticHostName(slotId: number, originIdx: number, portSuffix: string) {
  const bridge = globalThis.__MILLWRIGHT_HOST_BRIDGE__;
  if (bridge) {
    return `h${bridge.hostId}g${bridge.hostGen}-t${slotId}-o${originIdx}.localhost${portSuffix}`;
  }
  return `t${slotId}-o${originIdx}.localhost${portSuffix}`;
}

export class PackedContextSession {
  slotId;
  sharedContext;
  declare facade: Context | null;
  baseURL;
  testInfo;
  declare ownedPages: Set<Page>;
  _originSeq;
  private readonly realToSyn;
  private readonly synToReal;
  declare routes: {url: RouteArgs[0], handler: RouteArgs[1], options?: RouteArgs[2]}[];
  declare initScripts: {script: Parameters<Page['addInitScript']>[0], arg?: unknown}[];
  declare bindings: Map<string, (page: Page) => Promise<import('playwright').Disposable>>;
  declare defaultTimeout: number | undefined;
  declare defaultNavigationTimeout: number | undefined;
  closed;

  constructor(slotId: number, sharedContext: Context & {_options?: ContextOptions}, baseURL: string | null, testInfo: TestInfo) {
    this.slotId = slotId;
    this.sharedContext = sharedContext;
    this.facade = null;
    this.baseURL = baseURL || null;
    this.testInfo = testInfo || null;
    this.ownedPages = new Set();
    this._originSeq = 0;
    this.realToSyn = new Map<string, {
      syntheticOrigin: string; syntheticHost: string; realHost: string;
      realOrigin: string; readyPromise: Promise<void> | null;
    }>();
    this.synToReal = new Map<string, string>();
    this.routes = [];
    this.initScripts = [];
    this.bindings = new Map();
    this.defaultTimeout = undefined;
    this.defaultNavigationTimeout = undefined;
    this.closed = false;
  }

  private parseNavigation(rawUrl: string) {
    if (typeof rawUrl !== 'string' || !rawUrl)
      return null;
    if (rawUrl.startsWith('about:') || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:'))
      return null;
    let parsed;
    try {
      parsed = this.baseURL ? new URL(rawUrl, this.baseURL) : new URL(rawUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null;
    return parsed;
  }

  toSyntheticUrl(rawUrl: string) {
    const parsed = this.parseNavigation(rawUrl);
    return parsed ? this.mapNavigation(parsed) : rawUrl;
  }

  private mapNavigation(parsed: URL) {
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

  async ensureSyntheticUrl(rawUrl: string) {
    const parsed = this.parseNavigation(rawUrl);
    if (!parsed) return rawUrl;
    const mapped = this.mapNavigation(parsed);
    const rec = this.realToSyn.get(parsed.origin);
    if (rec && rec.readyPromise) {
      await rec.readyPromise;
      rec.readyPromise = null;
    }
    return mapped;
  }

  toRealUrl(rawUrl: string) {
    if (typeof rawUrl !== 'string' || !rawUrl)
      return rawUrl;
    for (const [synOrigin, realOrigin] of this.synToReal.entries()) {
      if (rawUrl === synOrigin || rawUrl.startsWith(`${synOrigin}/`) || rawUrl.startsWith(`${synOrigin}?`) || rawUrl.startsWith(`${synOrigin}#`)) {
        return realOrigin + rawUrl.slice(synOrigin.length);
      }
    }
    return rawUrl;
  }

  private cookieUrl(url: string) {
    const mapped = this.toSyntheticUrl(url);
    if (!this.synToReal.has(new URL(mapped).origin))
      throw new Error('[millwright] Unscoped cookies require packRenderers.isolateTests');
    return mapped;
  }

  async cookies(urls?: string | string[]) {
    const scoped = urls ? (Array.isArray(urls) ? urls : [urls]).map(url => this.cookieUrl(url))
      : Array.from(this.synToReal.keys());
    return scoped.length ? this.sharedContext.cookies(scoped) : [];
  }

  async addCookies(cookies: Parameters<Context['addCookies']>[0]) {
    const rewritten = cookies.map(cookie => {
      if (cookie.url && !cookie.domain) return { ...cookie, url: this.cookieUrl(cookie.url) };
      if (!cookie.url && cookie.domain && this.baseURL) {
        const domain = cookie.domain.replace(/^\./, '').toLowerCase();
        if (domain === new URL(this.baseURL).hostname.toLowerCase())
          return { ...cookie, domain: new URL(this.cookieUrl(this.baseURL)).hostname };
      }
      throw new Error('[millwright] Unscoped cookies require packRenderers.isolateTests');
    });
    await this.sharedContext.addCookies(rewritten);
  }

  async clearCookies() {
    for (const origin of Array.from(this.synToReal.keys())) {
      await this.sharedContext.clearCookies({ domain: new URL(origin).hostname }).catch(() => {});
    }
  }

  _wrapUrlAccessor<T extends { url(): string; __mwUrlWrapped?: boolean } | null>(obj: T) {
    if (!obj || typeof obj.url !== 'function' || obj.__mwUrlWrapped)
      return obj;
    obj.__mwUrlWrapped = true;
    const orig = obj.url.bind(obj);
    obj.url = () => this.toRealUrl(orig());
    return obj;
  }

  _wrapFrame(frame: Frame & {__mwPackedWrapped?: boolean, _expect?: FrameExpect}) {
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

  /** @function wrapPage */
  wrapPage(page: Page) {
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
        const mapped = typeof url === 'string' && !url.startsWith('*') ? this.toSyntheticUrl(url) : url;
        return origWaitForURL(mapped, options);
      };
    }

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
      } catch {} finally {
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
