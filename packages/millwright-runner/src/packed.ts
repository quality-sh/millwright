import { readFile } from 'node:fs/promises';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
const shared = new WeakMap<Browser, Map<string, Promise<BrowserContext>>>();
async function acquire(browser: Browser, options: BrowserContextOptions) {
  const cache = shared.get(browser) ?? new Map<string, Promise<BrowserContext>>();
  shared.set(browser, cache);
  const key = JSON.stringify(options);
  const pending = cache.get(key) ?? browser.newContext(options);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (e) {
    cache.delete(key);
    throw e;
  }
}
function address(path: string, origin: string) {
  const url = new URL(path, origin);
  if (url.origin === process.env.MW_SUT_ORIGIN) {
    return origin + url.pathname + url.search + url.hash;
  }
  return url.href;
}
function pageFor(page: Page, origin: string, context: BrowserContext) {
  return new Proxy(page, {
    get(target, key) {
      if (key === 'goto') {
        return (path: string, options?: Parameters<Page['goto']>[1]) =>
          target.goto(address(path, origin), options);
      }
      if (key === 'context') {
        return () => context;
      }
      return Reflect.get(target, key);
    },
  });
}
async function seed(context: BrowserContext, state: BrowserContextOptions['storageState'], origin: string) {
  if (!state) {
    return;
  }
  const data: Exclude<typeof state, string> =
    typeof state === 'string' ? JSON.parse(await readFile(state, 'utf8')) : state;
  const host = new URL(process.env.MW_SUT_ORIGIN ?? '').hostname;
  const cookies = data.cookies
    .filter((c) => c.domain.replace(/^\./, '') === host)
    .map((c) => ({ ...c, domain: new URL(origin).hostname }));
  await context.addCookies(cookies);
}
export async function packedContext(browser: Browser, options: BrowserContextOptions, origin?: string) {
  const { storageState, baseURL, ...rest } = options;
  if (!origin || baseURL !== process.env.MW_SUT_ORIGIN) {
    throw Error('Packed contexts require a registered synthetic origin and matching baseURL');
  }
  const site = origin;
  const context = await acquire(browser, rest);
  const pages = new Set<Page>();
  await seed(context, storageState, origin);
  async function close() {
    await Promise.allSettled([...pages].map((page) => page.close()));
    await context.clearCookies({ domain: new URL(site).hostname });
  }
  async function newPage(): Promise<Page> {
    const page = await context.newPage();
    pages.add(page);
    return pageFor(page, site, facade);
  }
  const facade: BrowserContext = new Proxy(context, {
    get(target, key) {
      if (key === 'newPage') {
        return newPage;
      }
      if (key === 'close') {
        return close;
      }
      if (key === 'pages') {
        return () => [...pages];
      }
      return Reflect.get(target, key);
    },
  });
  return facade;
}
