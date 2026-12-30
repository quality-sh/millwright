import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';

const shared = new WeakMap<Browser, Map<string, Promise<BrowserContext>>>();
const used = new WeakMap<BrowserContext, Set<string>>();
async function acquire(browser: Browser, options: BrowserContextOptions) {
  const cache = shared.get(browser) ?? new Map<string, Promise<BrowserContext>>();
  shared.set(browser, cache);
  const key = JSON.stringify(options);
  const pending = cache.get(key) ?? browser.newContext(options);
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
  const sites = used.get(context) ?? new Set<string>();
  used.set(context, sites);
  if (!sites.has(site)) {
    sites.add(site);
    return;
  }
  const page = await context.newPage();
  try {
    const session = await context.newCDPSession(page);
    await session.send('Storage.clearDataForOrigin', {
      origin: site,
      storageTypes: 'local_storage,indexeddb,cache_storage,service_workers',
    });
  } finally {
    await page.close();
  }
}
function pageFor(page: Page, sut: string, site: string, context: BrowserContext, track: (p: Page) => Page) {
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
          target.goto(address(path, sut, site), opts);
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
// @provenance rule: rule_mw_pack_renderers_origin_isolation
export async function packedContext(
  browser: Browser,
  options: BrowserContextOptions,
  origin?: string,
  trace = false,
) {
  const { storageState, baseURL, ...rest } = options;
  const sut = new URL(process.env.MW_SUT_ORIGIN ?? baseURL ?? '').origin;
  if (!origin || baseURL?.replace(/\/+$/, '') !== sut) {
    throw Error('Packed contexts require a registered synthetic origin and matching baseURL');
  }
  const site = new URL(origin).origin;
  const state = await stateFor(storageState, sut, site);
  const dedicated = trace || state.origins.length > 0;
  const context = dedicated
    ? await browser.newContext({ ...rest, storageState: state })
    : await acquire(browser, rest);
  if (!dedicated) {
    await reset(context, site);
    await context.addCookies(state.cookies);
  }
  const pages = new Map<Page, Page>();
  const events = new EventEmitter();
  const timeouts = new Map<'setDefaultTimeout' | 'setDefaultNavigationTimeout', number>();
  function track(page: Page): Page {
    const known = pages.get(page);
    if (known) {
      return known;
    }
    const wrapped = pageFor(page, sut, site, facade, track);
    pages.set(page, wrapped);
    for (const [key, ms] of timeouts) {
      page[key](ms);
    }
    page.once('close', () => pages.delete(page));
    page.on('popup', track);
    events.emit('page', wrapped);
    return wrapped;
  }
  async function close() {
    if (dedicated) {
      await context.close();
      return;
    }
    await Promise.allSettled([...pages.keys()].map((page) => page.close()));
    await context.clearCookies({ domain: new URL(site).hostname });
    events.removeAllListeners();
  }
  // @provenance rule: rule_mw_packed_facade
  const facade: BrowserContext = new Proxy(context, {
    get(target, key) {
      if (key === 'newPage') {
        return async () => track(await context.newPage());
      }
      if (key === 'close') {
        return close;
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
      const value = Reflect.get(target, key);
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
        return (event: string, ...args: unknown[]) =>
          event === 'page'
            ? Reflect.apply(Reflect.get(events, key), events, [event, ...args])
            : value(event, ...args);
      }
      return value;
    },
  });
  return facade;
}
