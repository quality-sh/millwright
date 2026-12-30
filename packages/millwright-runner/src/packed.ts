import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type CDPSession,
} from 'playwright-core';
import { limit } from './engine.ts';
import { protect } from './isolation.ts';
import { setTimeout as delay } from 'node:timers/promises';

const shared = new WeakMap<Browser, Map<string, Promise<BrowserContext>>>();
const used = new WeakMap<BrowserContext, Set<string>>();
type Warmup = { ready: Promise<void>; remaining: number; scripts: Map<string, string>; control: CDPSession };
const warmups = new WeakMap<BrowserContext, Warmup>();
async function discover(page: Page, site: string, pool: Warmup) {
  const file = process.env.MW_ASSET_MANIFEST;
  if (!file) return;
  const paths = new Set(
    (await readFile(file, 'utf8')).split('\n').map((line) => '/' + line.slice(64).trim()),
  );
  const scripts = await page.evaluate(() =>
    Array.from(document.scripts)
      .filter(
        (s) => s.src && !s.integrity && s.crossOrigin === null && (!s.type || s.type === 'text/javascript'),
      )
      .map((s) => [s.src, s.getAttribute('src')]),
  );
  for (const [src, raw] of scripts) {
    if (!src || !raw) continue;
    const url = new URL(src);
    if (url.origin === site && !url.search && paths.has(url.pathname))
      pool.scripts.set(raw, `${url.protocol}//assets.localhost:${url.port}${url.pathname}`);
  }
}
function sharedScripts(html: string, pool: Warmup) {
  if (!/<base\s+href=["']\/["']\s*\/?>/i.test(html)) return html;
  return html.replace(/<script\s[^<>]*>/gi, (tag) => {
    if (/\s(?:integrity|crossorigin)\b/i.test(tag) || /\stype\s*=(?!["']text\/javascript["'])/i.test(tag))
      return tag;
    return tag.replace(
      /(\ssrc=["'])([^"']+)(["'])/i,
      (_, start, src, end) => start + (pool.scripts.get(src) ?? src) + end,
    );
  });
}
const redirected = new WeakSet<Page>();
async function redirect(page: Page, site: string, pool: Warmup) {
  if (!pool.scripts.size || redirected.has(page)) return;
  await pool.control.send('Browser.setPermission', {
    permission: { name: 'loopback-network' },
    setting: 'granted',
    origin: site,
  });
  redirected.add(page);
  const session = await page.context().newCDPSession(page);
  session.on('Fetch.requestPaused', async ({ requestId, responseStatusCode, responseHeaders }) => {
    const resume = () => session.send('Fetch.continueRequest', { requestId }).catch(() => {});
    if (
      responseStatusCode !== 200 ||
      !responseHeaders?.some(
        (h) => h.name.toLowerCase() === 'content-type' && h.value.startsWith('text/html'),
      )
    )
      return resume();
    try {
      const { body, base64Encoded } = await session.send('Fetch.getResponseBody', { requestId });
      const html = base64Encoded ? Buffer.from(body, 'base64').toString() : body;
      const rewritten = sharedScripts(html, pool);
      if (rewritten === html) return resume();
      await session.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        body: Buffer.from(rewritten).toString('base64'),
        responseHeaders: responseHeaders.filter(
          (h) =>
            !['content-length', 'content-encoding', 'transfer-encoding', 'etag', 'digest'].includes(
              h.name.toLowerCase(),
            ),
        ),
      });
    } catch {
      await resume();
    }
  });
  await session.send('Fetch.enable', {
    patterns: [{ resourceType: 'Document', requestStage: 'Response', urlPattern: site + '/*' }],
  });
}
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
  const timer = setTimeout(gate.resolve, 2500);
  try {
    await redirect(page, site, pool);
    const response = await page.goto(url, opts);
    if (stage === 3) await discover(page, site, pool);
    if (stage === 2 || stage === 1) await delay(stage === 2 ? 100 : 400);
    return response;
  } finally {
    clearTimeout(timer);
    gate.resolve();
  }
}
async function profile(browser: Browser, options: BrowserContextOptions) {
  const session = await browser.newBrowserCDPSession();
  const command = await session.send('Browser.getBrowserCommandLine').finally(() => session.detach());
  const dir = command.arguments
    .find((a) => a.startsWith('--user-data-dir='))
    ?.slice('--user-data-dir='.length);
  if (!dir) throw Error('Missing Chromium profile');
  const [port, path] = (await readFile(`${dir}/DevToolsActivePort`, 'utf8')).split('\n');
  const connection = await chromium.connectOverCDP(`ws://127.0.0.1:${Number(port)}${path}`);
  browser.once('disconnected', () => void connection.close());
  const context = connection.contexts()[0];
  if (options.extraHTTPHeaders) await context.setExtraHTTPHeaders(options.extraHTTPHeaders);
  const anchors = await Promise.all(Array.from({ length: limit }, () => context.newPage()));
  const control = await context.newCDPSession(anchors[0]);
  const wrapped = protect(context);
  warmups.set(wrapped, { ready: Promise.resolve(), remaining: 3, scripts: new Map(), control });
  return wrapped;
}
async function acquire(browser: Browser, options: BrowserContextOptions) {
  const cache = shared.get(browser) ?? new Map<string, Promise<BrowserContext>>();
  shared.set(browser, cache);
  const key = JSON.stringify(options);
  const compatible = !cache.size && Object.keys(options).every((k) => k === 'extraHTTPHeaders');
  const pending = cache.get(key) ?? (compatible ? profile(browser, options) : browser.newContext(options));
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
  const anchor = warmups.get(context)?.control;
  const page = anchor ? undefined : await context.newPage();
  try {
    const session = anchor ?? (await context.newCDPSession(page!));
    await session.send('Storage.clearDataForOrigin', {
      origin: site,
      storageTypes: 'cookies,local_storage,indexeddb,cache_storage,service_workers',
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
      return (await context.cookies(mapped)).filter(own);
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
          navigate(target, site, pool, address(path, sut, site), opts);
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
  const storage = scopedStorage(context, site, sut);
  const events = new EventEmitter();
  const timeouts = new Map<'setDefaultTimeout' | 'setDefaultNavigationTimeout', number>();
  function track(page: Page): Page {
    const known = pages.get(page);
    if (known) {
      return known;
    }
    const wrapped = pageFor(page, sut, site, facade, track, warmups.get(context));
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
      if (Object.hasOwn(storage, key)) return Reflect.get(storage, key);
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
