import { readFile, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type Frame,
  type CDPSession,
} from 'playwright-core';
import { limit, launchProfile } from './engine.ts';
import { contextDefaults } from './defaults.ts';
import { pool } from './client.ts';
import { beforeClose, protect } from './isolation.ts';
import { active } from './dsl.ts';
import { registerURL } from './packed-url.ts';

const shared = new WeakMap<Browser, Map<string, Promise<BrowserContext>>>();
const sharedContexts = new WeakSet<BrowserContext>();
export function isSharedContext(context: BrowserContext) {
  return sharedContexts.has(context);
}
type Warmup = { remaining: number; control: CDPSession; close: () => Promise<void> };
const warmups = new WeakMap<BrowserContext, Warmup>();
async function traceProfile(context: BrowserContext, session: CDPSession, path: string) {
  const command = await session.send('Browser.getBrowserCommandLine');
  const args = command.arguments;
  const events: object[] = [];
  const hosts = new Set<string>();
  session.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      const name = Reflect.get(event, 'name');
      const args: unknown = Reflect.get(event, 'args');
      if (name !== 'v8.compile' || !args || typeof args !== 'object') continue;
      const data: unknown = Reflect.get(args, 'data');
      if (data && typeof data === 'object' && String(Reflect.get(data, 'url')).includes('assets.localhost'))
        events.push({ ...data, name, host: hosts.size === 1 ? [...hosts][0] : null });
    }
  });
  const anchors = context.pages().length;
  const version = context.browser()?.version();
  let pending = Promise.resolve();
  let users = 0;
  async function start() {
    await session.send('Tracing.start', {
      categories: 'v8,disabled-by-default-v8.compile,devtools.timeline',
    });
  }
  async function stop() {
    const done = new Promise<void>((resolve) => session.once('Tracing.tracingComplete', () => resolve()));
    await session.send('Tracing.end');
    await done;
    hosts.clear();
    await writeFile(
      path,
      JSON.stringify({
        version,
        anchors,
        events,
        cbor: args.includes('--remote-debugging-pipe=cbor'),
        lazyPaint: args.includes('--enable-begin-frame-control'),
      }),
    );
  }
  return async (site: string, navigate: () => ReturnType<Page['goto']>) => {
    if (users === 0) pending = pending.then(start);
    users++;
    try {
      await pending;
      hosts.add(new URL(site).host);
      return await navigate();
    } finally {
      users--;
      if (!users && hosts.size) {
        pending = stop();
        await pending;
      }
    }
  };
}
const traces = new WeakMap<Warmup, Awaited<ReturnType<typeof traceProfile>>>();
function waitsForLoad(opts?: Parameters<Page['goto']>[1]) {
  return (opts?.waitUntil ?? 'load') === 'load';
}
export async function navigate(
  page: Page,
  site: string,
  pool: Warmup | undefined,
  url: string,
  opts?: Parameters<Page['goto']>[1],
) {
  if (!pool || !url.startsWith(site + '/')) return page.goto(url, opts);
  const stage = pool.remaining;
  if (stage) pool.remaining--;
  const trace = traces.get(pool);
  const load = () => page.goto(url, opts);
  const response = await (trace ? trace(site, load) : load());
  if (stage && waitsForLoad(opts) && response?.headers()['content-type']?.match(/^text\/html(?:;|$)/i)) {
    await page.waitForLoadState('load', { timeout: opts?.timeout });
  }
  return response;
}
async function profile(browser: Browser, options: BrowserContextOptions, pin: string) {
  const launch = pool.profiles.get(browser) ?? pool.custom.get(browser);
  if (!launch) throw Error('Packed profiles require a known Chromium launch');
  const { context, close } = await active.exit(() => launchProfile(launch, pin, options.extraHTTPHeaders));
  try {
    const anchors = context.pages();
    await Promise.all(Array.from({ length: limit - anchors.length }, () => context.newPage()));
    const control = await context.newCDPSession(context.pages()[0]);
    const wrapped = protect(context);
    const pool = { remaining: 3, control, close };
    if (process.env.MW_V8_TRACE)
      traces.set(pool, await traceProfile(context, control, process.env.MW_V8_TRACE));
    warmups.set(wrapped, pool);
    const previous = beforeClose.get(browser);
    beforeClose.set(browser, async () => {
      await Promise.all([previous?.(), close()]);
    });
    browser.once('disconnected', () => void close().catch(() => {}));
    if (!browser.isConnected()) throw Error('Browser disconnected');
    return wrapped;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
async function acquire(browser: Browser, options: BrowserContextOptions, pin: string) {
  const cache = shared.get(browser) ?? new Map<string, Promise<BrowserContext>>();
  shared.set(browser, cache);
  const compatible = Object.entries(options).every(([key, value]) =>
    key === 'extraHTTPHeaders' || (Object.hasOwn(contextDefaults, key) && isDeepStrictEqual(value, Reflect.get(contextDefaults, key))),
  );
  const key = JSON.stringify(compatible ? ['profile', options.extraHTTPHeaders] : options);
  const existing = cache.get(key);
  if (existing) return existing;
  const opened = compatible ? profile(browser, options, pin) : active.exit(() => browser.newContext(options));
  const pending = opened.then(context => {
    sharedContexts.add(context);
    return context;
  });
  cache.set(key, pending);
  const forget = () => {
    if (cache.get(key) === pending) cache.delete(key);
  };
  try {
    const context = await pending;
    evict.set(context, forget);
    context.once('close', forget);
    return context;
  } catch (error) {
    forget();
    throw error;
  }
}
const evict = new WeakMap<BrowserContext, () => void>();
function address(path: string, from: string, to: string) {
  const url = new URL(path, from);
  return url.origin === from ? to + url.pathname + url.search + url.hash : url.href;
}
function route(path: unknown, from: string, to: string) {
  if (typeof path !== 'string' || path.startsWith('*')) {
    return path;
  }
  if (path.startsWith(from + '/')) {
    return to + path.slice(from.length);
  }
  if (path.startsWith('/')) {
    return to + path;
  }
  return address(path, from, to);
}
async function stateFor(state: BrowserContextOptions['storageState'], sut: string, site: string) {
  const data: Exclude<typeof state, string> =
    typeof state === 'string' ? JSON.parse(await readFile(state, 'utf8')) : state;
  const host = new URL(sut).hostname;
  const cookies = (data?.cookies ?? [])
    .filter((c) => c.domain.replace(/^\./, '') === host)
    .map((c) => ({ ...c, domain: new URL(site).hostname }));
  const origins = (data?.origins ?? [])
    .filter((entry) => new URL(entry.origin).origin === sut)
    .map((entry) => ({ ...entry, origin: site }));
  return { cookies, origins };
}
async function reset(context: BrowserContext, site: string) {
  const anchor = warmups.get(context)?.control;
  const page = anchor ? undefined : await context.newPage();
  try {
    const session = anchor ?? (await context.newCDPSession(page!));
    await session.send('Storage.clearDataForOrigin', {
      origin: site,
      storageTypes: 'all',
    });
  } finally {
    await page?.close();
  }
}
function scopedStorage(context: BrowserContext, site: string, sut: string) {
  const domain = new URL(site).hostname;
  const own = (cookie: { domain: string }) => cookie.domain.replace(/^\./, '') === domain;
  return {
    async cookies(urls?: string | string[]) {
      const mapped = urls === undefined ? undefined : [urls].flat().map((url) => address(url, sut, site));
      return (await context.cookies(mapped))
        .filter(own)
        .map((c) => ({ ...c, domain: new URL(sut).hostname }));
    },
    clearCookies(options?: Parameters<BrowserContext['clearCookies']>[0]) {
      return context.clearCookies({ ...options, domain });
    },
    async addCookies(cookies: Parameters<BrowserContext['addCookies']>[0]) {
      await context.addCookies(
        cookies.map((cookie) => {
          if (cookie.url) {
            const url = address(cookie.url, sut, site);
            if (new URL(url).origin !== site) throw Error('Cookie outside packed origin');
            return { ...cookie, url };
          }
          const host = cookie.domain?.replace(/^\./, '');
          if (host !== new URL(sut).hostname && host !== domain) throw Error('Cookie outside packed origin');
          return { ...cookie, domain };
        }),
      );
    },
  };
}
function isPage(value: object): value is Page {
  return 'mainFrame' in value && typeof value.mainFrame === 'function' && 'context' in value;
}
function isHandle(value: object) {
  return ['page', 'frame', 'frameLocator', 'ownerFrame', 'request', 'asElement'].some(
    (key) => typeof Reflect.get(value, key) === 'function',
  );
}
function handleScope(track: (page: Page) => Page, dedicated: boolean) {
  const cache = new WeakMap<object, object>();
  function scoped(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    if (value instanceof Promise) return value.then(scoped);
    if (Array.isArray(value)) return value.map(scoped);
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, scoped(v)]));
    if (isPage(value)) return track(protect(value));
    if (!isHandle(value)) return value;
    const known = cache.get(value);
    if (known) return known;
    const wrapped = new Proxy(value, {
      get(target, key) {
        if (!dedicated && key === 'fetch' && typeof Reflect.get(target, 'fulfill') === 'function')
          throw Error('Unsupported packed route operation: fetch');
        const member = Reflect.get(target, key);
        return typeof member === 'function'
          ? (...args: unknown[]) => scoped(member.apply(target, args))
          : member;
      },
    });
    cache.set(value, wrapped);
    return wrapped;
  }
  return scoped;
}
type Scope = ReturnType<typeof handleScope>;
function eventHandlers(scoped: Scope, ready: (page: Page) => Promise<Page>, context: BrowserContext) {
  const handlers = new WeakMap<Function, Function>();
  const popups = new WeakMap<Function, Function>();
  function popupListener(callback: Function) {
    const owner = active.getStore();
    return (page: Page) =>
      ready(page)
        .then(
          (p) => callback(p),
          () => undefined,
        )
        .catch((error) => owner?.deadline.reject(error));
  }
  function listener(callback: Function, popup: boolean, key: string) {
    if (popup && key === 'waitForEvent') return async (page: Page) => callback(await ready(page));
    const cache = popup ? popups : handlers;
    const known = cache.get(callback);
    if (known) return known;
    const wrapped = popup ? popupListener(callback) : (...args: unknown[]) => callback(...args.map(scoped));
    cache.set(callback, wrapped);
    return wrapped;
  }
  function binding(fn: Function) {
    return (source: { page: Page; frame: Frame }, ...args: unknown[]) =>
      fn({ context, page: scoped(source.page), frame: scoped(source.frame) }, ...args.map(scoped));
  }
  return (key: string, args: unknown[]) => {
    const popup = args[0] === 'popup';
    const index = ['waitForRequest', 'waitForResponse'].includes(key) ? 0 : 1;
    const fn = args[index];
    if (key === 'exposeBinding' && typeof fn === 'function') args[index] = binding(fn);
    else if (typeof fn === 'function') args[index] = listener(fn, popup, key);
    else if (fn && typeof fn === 'object' && 'predicate' in fn && typeof fn.predicate === 'function') {
      args[index] = { ...fn, predicate: listener(fn.predicate, popup, key) };
    }
  };
}
const callbacks = new Set([
  'on',
  'once',
  'addListener',
  'prependListener',
  'prependOnceListener',
  'off',
  'removeListener',
  'route',
  'unroute',
  'routeWebSocket',
  'waitForRequest',
  'waitForResponse',
  'waitForEvent',
  'exposeBinding',
]);
function pageFor(
  page: Page,
  sut: string,
  site: string,
  context: BrowserContext,
  scoped: Scope,
  ready: (p: Page) => Promise<Page>,
  dedicated: boolean,
  pool?: Warmup,
  base = sut,
) {
  const bind = eventHandlers(scoped, ready, context);
  const visible = (url: string) => address(url, site, sut);
  const handles = {
    context: () => context,
    url: () => visible(page.url()),
    routeFromHAR(har: string, opts?: Parameters<Page['routeFromHAR']>[1]) {
      if (!dedicated && opts?.update) throw Error('Unsupported packed page operation: routeFromHAR');
      return page.routeFromHAR(har, dedicated ? opts : { ...opts, update: false });
    },
    goto: (path: string, opts?: Parameters<Page['goto']>[1]) =>
      scoped(navigate(page, site, pool, address(new URL(path, base).href, sut, site), opts)),
  };
  const facade = new Proxy(page, {
    get(target, key) {
      if (!dedicated && (key === 'request' || key === 'clock'))
        throw Error(`Unsupported packed page operation: ${key}`);
      if (Object.hasOwn(handles, key)) return Reflect.get(handles, key);
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const method = String(key);
        if (
          ['route', 'unroute', 'routeWebSocket', 'waitForRequest', 'waitForResponse', 'waitForURL'].includes(
            method,
          )
        )
          args[0] = route(args[0], sut, site);
        if (callbacks.has(method)) bind(method, args);
        const result = value.apply(target, args);
        if (key === 'waitForEvent' && args[0] === 'popup') return result.then(ready);
        return scoped(result);
      };
    },
  });
  registerURL(facade, { page, base, visible });
  return facade;
}
function fresh(origin: string) {
  const url = new URL(origin);
  const seed = BigInt('0x' + url.hostname.split('.')[0].replaceAll('-', '')).toString(36);
  url.hostname = `${crypto.randomUUID()}-${seed}.localhost`;
  return url.origin;
}
function assets(site: string) {
  const url = new URL(site);
  url.hostname = 'assets.localhost';
  return url.origin;
}
function matchesSite(origin: string, site: string) {
  return origin === site || origin === assets(site);
}
type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };
function containsFrame(tree: FrameTree, id: string): boolean {
  return tree.frame.id === id || !!tree.childFrames?.some((child) => containsFrame(child, id));
}
const guards = new WeakMap<Browser, ReturnType<typeof installGuard>>();
async function installGuard(browser: Browser) {
  const session = await browser.newBrowserCDPSession();
  const sites = new Map<string, string>();
  const contexts = new Map<string, Map<CDPSession, string>>();
  async function inherited(id: string) {
    const parents = [...contexts.values()].flatMap((sessions) => [...sessions]);
    const matches = await Promise.all(
      parents.map(async ([parent, site]) => {
        const tree = await parent.send('Page.getFrameTree').catch(() => undefined);
        return tree && containsFrame(tree.frameTree, id) ? site : undefined;
      }),
    );
    return matches.find(Boolean);
  }
  async function allowed(id: string, url: string) {
    const origin = new URL(url).origin;
    const known = sites.get(id);
    if (known) return matchesSite(origin, known);
    const info = await session.send('Target.getTargetInfo', { targetId: id }).catch(() => undefined);
    if (!info) {
      const guarded = new Set(sites.keys());
      const parent = sites.get(id) ?? (await inherited(id));
      if (parent) return matchesSite(origin, parent);
      const { targetInfos } = await session.send('Target.getTargets');
      const attached = sites.get(id);
      if (attached) return matchesSite(origin, attached);
      return targetInfos.every(({ browserContextId, targetId, openerId }) => {
        if (!contexts.has(browserContextId ?? '') || guarded.has(targetId)) return true;
        const site = sites.get(targetId) ?? (openerId && sites.get(openerId));
        return !!site && matchesSite(origin, site);
      });
    }
    const { openerId, browserContextId } = info.targetInfo;
    const packed = contexts.get(browserContextId ?? '');
    if (!packed) return true;
    const site = sites.get(id) ?? (openerId && sites.get(openerId));
    if (site) return matchesSite(origin, site);
    return [...packed.values()].some((s) => matchesSite(origin, s));
  }
  session.on('Fetch.requestPaused', ({ requestId, frameId, request }) => {
    void allowed(frameId, request.url)
      .catch(() => false)
      .then((ok) =>
        ok
          ? session.send('Fetch.continueRequest', { requestId })
          : session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }),
      )
      .catch(() => {});
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return { sites, contexts };
}
function browserGuard(browser: Browser) {
  const existing = guards.get(browser);
  if (existing) return existing;
  const pending = installGuard(browser).catch((error) => {
    guards.delete(browser);
    throw error;
  });
  guards.set(browser, pending);
  return pending;
}
async function guard(context: BrowserContext, session: CDPSession, page: Page, site: string) {
  const browser = context.browser();
  if (!browser) throw Error('Missing packed browser');
  const { sites, contexts } = await browserGuard(browser);
  const { targetInfo } = await session.send('Target.getTargetInfo');
  const id = targetInfo.browserContextId ?? '';
  const packed = contexts.get(id) ?? new Map<CDPSession, string>();
  contexts.set(id, packed);
  packed.set(session, site);
  const frames = new Set([targetInfo.targetId]);
  sites.set(targetInfo.targetId, site);
  function attach({ frameId }: { frameId: string }) {
    frames.add(frameId);
    sites.set(frameId, site);
  }
  function detach({ frameId }: { frameId: string }) {
    frames.delete(frameId);
    sites.delete(frameId);
  }
  session.on('Page.frameAttached', attach);
  session.on('Page.frameDetached', detach);
  function cleanup() {
    if (!packed.delete(session)) return;
    session.off('Page.frameAttached', attach);
    session.off('Page.frameDetached', detach);
    page.off('close', cleanup);
    for (const frame of frames) sites.delete(frame);
    if (!packed.size) contexts.delete(id);
  }
  page.once('close', cleanup);
  try {
    if (page.isClosed()) throw Error('Closed page');
    await session.send('Page.enable');
  } catch (error) {
    cleanup();
    throw error;
  }
}
async function restrict(context: BrowserContext, page: Page, site: string) {
  const session = await context.newCDPSession(page);
  await guard(context, session, page, site);
  await session.send('Network.enable');
  await session.send('Network.setBlockedURLs', {
    urlPatterns: [
      { urlPattern: site + '/*', block: false },
      { urlPattern: assets(site) + '/*', block: false },
      { urlPattern: '*://*', block: true },
      { urlPattern: '*://*:*/*', block: true },
    ],
  });
}
async function open(
  browser: Browser,
  options: BrowserContextOptions,
  origin: string | undefined,
  trace: boolean,
) {
  const { storageState, baseURL, ...settings } = options;
  const sut = new URL(process.env.MW_SUT_ORIGIN ?? baseURL ?? '').origin;
  if (!origin || !baseURL || new URL(baseURL).origin !== sut)
    throw Error('Packed contexts require a registered synthetic origin and matching baseURL');
  const rest = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined));
  const registered = new URL(origin);
  const state = await stateFor(storageState, sut, registered.origin);
  if (trace || state.origins.length) {
    const context = await browser.newContext({ ...rest, storageState: state, baseURL: undefined });
    return { context, site: registered.origin, sut, dedicated: true, baseURL };
  }
  const site = fresh(origin);
  const context = await acquire(browser, rest, registered.hash.slice(1));
  await context.addCookies(state.cookies.map((c) => ({ ...c, domain: new URL(site).hostname })));
  return { context, site, sut, dedicated: false, baseURL };
}
// @provenance rule: rule_mw_pack_renderers_origin_isolation
export async function packedContext(
  browser: Browser,
  options: BrowserContextOptions,
  origin?: string,
  trace = false,
) {
  const { context, site, sut, dedicated, baseURL } = await open(browser, options, origin, trace);
  const pages = new Map<Page, Page>();
  const storage = scopedStorage(context, site, sut);
  const events = new EventEmitter();
  const timeouts = new Map<'setDefaultTimeout' | 'setDefaultNavigationTimeout', number>();
  const pending = new WeakMap<Page, Promise<Page>>();
  function ready(input: Page) {
    const page = protect(input);
    const known = pending.get(page);
    if (known) return known;
    const result = preparePage(page);
    pending.set(page, result);
    return result;
  }
  const scoped = handleScope(track, dedicated);
  const tracked = new WeakMap<Page, Page>();
  function track(page: Page): Page {
    const known = tracked.get(page);
    if (known) {
      return known;
    }
    const wrapped = pageFor(page, sut, site, facade, scoped, ready, dedicated, warmups.get(context), baseURL);
    tracked.set(page, wrapped);
    pages.set(page, wrapped);
    for (const [key, ms] of timeouts) {
      page[key](ms);
    }
    page.once('close', () => pages.delete(page));
    page.on('popup', (p) => {
      void ready(p).catch(() => {});
    });
    events.emit('page', wrapped);
    return wrapped;
  }
  async function close() {
    const hook = beforeClose.get(facade);
    beforeClose.delete(facade);
    try {
      await hook?.();
    } finally {
      events.removeAllListeners();
      await release();
    }
  }
  async function release() {
    if (dedicated) {
      await context.close();
      return;
    }
    try {
      await Promise.all([...pages.keys()].map((page) => page.close()));
      await active.exit(() => reset(context, site));
    } catch (error) {
      evict.get(context)?.();
      await (warmups.get(context)?.close() ?? context.close()).catch(() => {});
      throw error;
    }
  }
  let closing: Promise<void> | undefined;
  async function newPage() {
    if (closing) throw Error('Closed packed context');
    return ready(await context.newPage());
  }
  async function preparePage(page: Page) {
    try {
      await restrict(context, page, site);
      if (closing) throw Error('Closed packed context');
      return track(page);
    } catch (error) {
      if (!dedicated) beforeClose.delete(page);
      await page.close().catch(() => {});
      throw error;
    }
  }
  // @provenance rule: rule_mw_packed_facade
  const facade: BrowserContext = new Proxy(context, {
    get(target, key) {
      if (Object.hasOwn(storage, key)) return Reflect.get(storage, key);
      if (key === 'newPage') {
        return newPage;
      }
      if (key === 'close') {
        return () => (closing ??= close());
      }
      if (key === 'pages') {
        return () => [...pages.values()];
      }
      if (key === 'setDefaultTimeout' || key === 'setDefaultNavigationTimeout') {
        return (ms: number) => {
          timeouts.set(key, ms);
          for (const page of pages.keys()) {
            page[key](ms);
          }
        };
      }
      if (key === 'then') return undefined;
      if (
        [
          'on',
          'once',
          'addListener',
          'off',
          'removeListener',
          'prependListener',
          'prependOnceListener',
        ].includes(String(key))
      ) {
        return (event: string, ...args: unknown[]) => {
          if (event !== 'page') throw Error(`Unsupported packed event: ${event}`);
          Reflect.apply(Reflect.get(events, key), events, [event, ...args]);
          return facade;
        };
      }
      if (dedicated && key === 'tracing') return target.tracing;
      throw Error(`Unsupported packed context operation: ${String(key)}`);
    },
  });
  return facade;
}
