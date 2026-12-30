import { readFile, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type CDPSession,
} from 'playwright-core';
import { limit, launchProfile } from './engine.ts';
import { beforeClose, protect } from './isolation.ts';
import { active } from './dsl.ts';

const shared = new WeakMap<Browser, Map<string, Promise<BrowserContext>>>();
type Warmup = { ready: Promise<void>; remaining: number; control: CDPSession; close: () => Promise<void> };
const warmups = new WeakMap<BrowserContext, Warmup>();
async function traceProfile(context: BrowserContext, session: CDPSession, path: string) {
  const command = await session.send('Browser.getBrowserCommandLine');
  const args = command.arguments;
  const events: object[] = [];
  let host = '';
  session.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      const name = Reflect.get(event, 'name');
      const args: unknown = Reflect.get(event, 'args');
      if (name !== 'v8.compile' || !args || typeof args !== 'object') continue;
      const data: unknown = Reflect.get(args, 'data');
      if (data && typeof data === 'object' && String(Reflect.get(data, 'url')).includes('assets.localhost'))
        events.push({ name, host, ...data });
    }
  });
  const anchors = context.pages().length;
  const version = context.browser()?.version();
  return async (site: string, navigate: () => ReturnType<Page['goto']>) => {
    host = new URL(site).host;
    await session.send('Tracing.start', {
      categories: 'v8,disabled-by-default-v8.compile,devtools.timeline',
    });
    try {
      return await navigate();
    } finally {
      const done = new Promise<void>((resolve) => session.once('Tracing.tracingComplete', () => resolve()));
      await session.send('Tracing.end');
      await done;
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
  };
}
const traces = new WeakMap<Warmup, Awaited<ReturnType<typeof traceProfile>>>();
async function navigate(
  page: Page,
  site: string,
  pool: Warmup | undefined,
  url: string,
  opts?: Parameters<Page['goto']>[1],
) {
  if (!pool || !url.startsWith(site + '/') || url.startsWith(site + '/api/')) return page.goto(url, opts);
  const previous = pool.ready;
  const gate = Promise.withResolvers<void>();
  const stage = pool.remaining;
  if (stage) {
    pool.remaining--;
    pool.ready = gate.promise;
  }
  await previous;
  try {
    const trace = traces.get(pool);
    const load = () => page.goto(url, opts);
    const response = await (trace ? trace(site, load) : load());
    if (stage && response?.ok()) await page.waitForLoadState('load');
    return response;
  } finally {
    gate.resolve();
  }
}
async function profile(browser: Browser, options: BrowserContextOptions, pin: string) {
  const use = active.getStore()?.project.use;
  const launch = { headless: use?.headless, channel: use?.channel, ...use?.launchOptions };
  const { context, close } = await active.exit(() => launchProfile(launch, pin, options.extraHTTPHeaders));
  try {
    const anchors = context.pages();
    await Promise.all(Array.from({ length: limit - anchors.length }, () => context.newPage()));
    const control = await context.newCDPSession(context.pages()[0]);
    const wrapped = protect(context);
    const pool = { ready: Promise.resolve(), remaining: 3, control, close };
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
  const key = JSON.stringify(options);
  const compatible = Object.keys(options).every((k) => k === 'extraHTTPHeaders');
  const pending =
    cache.get(key) ?? (compatible ? profile(browser, options, pin) : browser.newContext(options));
  cache.set(key, pending);
  try {
    return await pending;
  } catch (e) {
    if (cache.get(key) === pending) {
      cache.delete(key);
    }
    throw e;
  }
}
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
function pageFor(
  page: Page,
  sut: string,
  site: string,
  context: BrowserContext,
  track: (p: Page) => Page,
  pool?: Warmup,
  base = sut,
) {
  const handlers = new WeakMap<Function, Function>();
  return new Proxy(page, {
    get(target, key) {
      if (key === 'context') {
        return () => context;
      }
      if (key === 'url') {
        return () => address(target.url(), site, sut);
      }
      if (key === 'goto') {
        return (path: string, opts?: Parameters<Page['goto']>[1]) =>
          navigate(target, site, pool, address(new URL(path, base).href, sut, site), opts);
      }
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        if (
          ['route', 'unroute', 'routeWebSocket', 'waitForRequest', 'waitForResponse', 'waitForURL'].includes(
            String(key),
          )
        ) {
          args[0] = route(args[0], sut, site);
        }
        const fn = args[1];
        if (args[0] === 'popup' && typeof fn === 'function') {
          const listener = handlers.get(fn) ?? ((p: Page) => fn(track(p)));
          handlers.set(fn, listener);
          args[1] = listener;
        }
        const result = value.apply(target, args);
        if (key === 'waitForEvent' && args[0] === 'popup') {
          return result.then(track);
        }
        return result;
      };
    },
  });
}
function fresh(origin: string) {
  const url = new URL(origin);
  const seed = BigInt('0x' + url.hostname.split('.')[0].replaceAll('-', '')).toString(36);
  url.hostname = `${crypto.randomUUID()}-${seed}.localhost`;
  return url.origin;
}
async function restrict(context: BrowserContext, page: Page, site: string) {
  const url = new URL(site);
  url.hostname = 'assets.localhost';
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setBlockedURLs', {
    urlPatterns: [
      { urlPattern: site + '/*', block: false },
      { urlPattern: url.origin + '/*', block: false },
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
    const context = await browser.newContext({ ...rest, storageState: state });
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
  function track(page: Page): Page {
    const known = pages.get(page);
    if (known) {
      return known;
    }
    const wrapped = pageFor(page, sut, site, facade, track, warmups.get(context), baseURL);
    pages.set(page, wrapped);
    for (const [key, ms] of timeouts) {
      page[key](ms);
    }
    page.once('close', () => pages.delete(page));
    page.on('popup', (p) => {
      track(p);
      void restrict(context, p, site).catch(() => p.close().catch(() => {}));
    });
    events.emit('page', wrapped);
    return wrapped;
  }
  async function close() {
    if (dedicated) {
      await context.close();
      return;
    }
    try {
      await Promise.all([...pages.keys()].map((page) => page.close()));
      await reset(context, site);
    } catch (error) {
      await (warmups.get(context)?.close() ?? context.close()).catch(() => {});
      throw error;
    } finally {
      events.removeAllListeners();
    }
  }
  let closing: Promise<void> | undefined;
  async function newPage() {
    if (closing) throw Error('Closed packed context');
    const page = await context.newPage();
    try {
      await restrict(context, page, site);
      if (closing) throw Error('Closed packed context');
      return track(page);
    } catch (error) {
      await page.close();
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
