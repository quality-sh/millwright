import type { BrowserContext as Context, Page } from 'playwright';
import type { TestInfo } from '@playwright/test';
import { EventEmitter } from 'node:events';
import type { PackedContextSession } from './packedSession.js';

type RouteArgs = Parameters<Page['route']>;

// @provenance rule: rule_mw_packed_facade
export function createPackedContextFacade(session: PackedContextSession) {
  const shared = session.sharedContext;
  const facadeOptions = { ...(shared._options || {}), ...(session.baseURL ? { baseURL: session.baseURL } : {}) };
  let ownerTestInfo = session.testInfo;
  let warmPage: Page | null = null;
  const events = new EventEmitter();

  const facade: Context = new Proxy(Object.create(null), {
    get(local: Record<PropertyKey, unknown>, prop) {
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
        return (((timeout) => {
          session.defaultTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultTimeout(timeout);
        }) as Context['setDefaultTimeout']);
      }
      if (prop === 'setDefaultNavigationTimeout') {
        return (((timeout) => {
          session.defaultNavigationTimeout = timeout;
          for (const p of session.ownedPages) p.setDefaultNavigationTimeout(timeout);
        }) as Context['setDefaultNavigationTimeout']);
      }
      if (prop === 'addInitScript') {
        return ((async (script, arg) => {
          session.initScripts.push({ script, arg });
          await Promise.all(Array.from(session.ownedPages, p => p.addInitScript(script, arg).catch(() => {})));
        }) as (...args: Parameters<Page['addInitScript']>) => Promise<void>);
      }
      if (prop === 'exposeFunction' || prop === 'exposeBinding') {
        return ((async (name, callback) => {
          if (session.bindings.has(name)) throw new Error(`Binding already registered: ${name}`);
          const install: (page: Page) => Promise<import('playwright').Disposable> = prop === 'exposeFunction'
            ? page => page.exposeFunction(name, callback)
            : page => page.exposeBinding(name, (source, ...args) => callback({ ...source, context: facade }, ...args));
          session.bindings.set(name, install);
          await Promise.all(Array.from(session.ownedPages, install));
        }) as (name: string, callback: (...args: unknown[]) => unknown) => Promise<void>);
      }
      if (prop === 'route') {
        return ((async (url, handler, options) => {
          session.routes.push({ url, handler, options });
          await Promise.all(Array.from(session.ownedPages, p => p.route(url, handler, options).catch(() => {})));
        }) as (...args: RouteArgs) => Promise<void>);
      }
      if (prop === 'unroute') {
        return ((async (url, handler) => {
          session.routes = session.routes.filter(r => r.url !== url || (handler && r.handler !== handler));
          await Promise.all(Array.from(session.ownedPages, p => p.unroute(url, handler).catch(() => {})));
        }) as Context['unroute']);
      }
      if (prop === 'unrouteAll') {
        return ((async (opts) => {
          session.routes.length = 0;
          await Promise.all(Array.from(session.ownedPages, p => p.unrouteAll(opts).catch(() => {})));
        }) as Context['unrouteAll']);
      }
      if (prop === 'cookies' || prop === 'addCookies' || prop === 'clearCookies')
        return session[prop].bind(session);
      if (prop === 'emit') return events.emit.bind(events);
      if (prop === 'on' || prop === 'once' || prop === 'off' || prop === 'removeListener' || prop === 'removeAllListeners') {
        return (((event, listener) => {
          events[prop](event, listener);
          return facade;
        }) as (event: string, listener: (...args: unknown[]) => void) => Context);
      }
      if (prop === 'isClosed') return () => session.closed;
      if (prop === 'browser') return () => shared.browser();
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop.startsWith('__bw')) return local[prop];
      if (prop in shared || prop === 'setHTTPCredentials')
        throw new Error(`[millwright] context.${prop} cannot be isolated with --pack-renderers; add this test to packRenderers.isolateTests or use --no-pack-renderers`);
      return undefined;
    },
    set(target: Record<PropertyKey, unknown>, prop, value: unknown) {
      if (prop === '__bwOwnerTestInfo') { ownerTestInfo = value as TestInfo; return true; }
      if (prop === '__bwWarmPage') { warmPage = value as Page | null; return true; }
      return typeof prop === 'string' && prop.startsWith('__bw') && Reflect.set(target, prop, value);
    },
  });
  session.facade = facade;
  return facade;
}
