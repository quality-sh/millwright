import type { Disposable, BrowserContext as Context, Page } from 'playwright';
import { EventEmitter } from 'node:events';
import type { PackedContextSession } from './packedSession.js';

type RouteArgs = Parameters<Page['route']>;

// @provenance rule: rule_mw_packed_facade
export function createPackedContextFacade(session: PackedContextSession) {
  const shared = session.sharedContext;
  const facadeOptions = { ...shared._options, ...(session.baseURL ? { baseURL: session.baseURL } : {}) };
  const metadata = new Map<PropertyKey, unknown>([
    ['__bwOwnerTestInfo', session.testInfo],
    ['__bwWarmPage', null],
  ]);
  const events = new EventEmitter();

  const target: object = {};
  Object.setPrototypeOf(target, null);
  const facade = new Proxy(target, {
    get(_, prop) {
      if (typeof prop === 'symbol' || prop === 'then') {
        return undefined;
      }
      if (prop === '__bwPackedSession') {
        return true;
      }
      if (prop.startsWith('__bw')) {
        return metadata.get(prop);
      }
      const operation = pageOperation(prop) ?? routingOperation(prop) ?? eventOperation(prop);
      if (operation) {
        return operation;
      }
      if (prop in shared || prop === 'setHTTPCredentials') {
        throw new Error(
          `[millwright] context.${prop} cannot be isolated with --pack-renderers; add this test to packRenderers.isolateTests or use --no-pack-renderers`,
        );
      }
      return undefined;
    },
    set(_, prop, value: unknown) {
      if (typeof prop !== 'string' || !prop.startsWith('__bw')) {
        return false;
      }
      metadata.set(prop, value);
      return true;
    },
  });
  function pageOperation(prop: string) {
    if (prop === '_options') {
      return facadeOptions;
    }
    if (prop === 'newPage') {
      return async () => {
        const page = await session.newPage();
        events.emit('page', page);
        return page;
      };
    }
    if (prop === 'pages') {
      return () => Array.from(session.ownedPages);
    }
    if (prop === 'close') {
      return async () => {
        if (session.closed) {
          return;
        }
        await session.close();
        events.emit('close', facade);
        events.removeAllListeners();
      };
    }
    if (prop === 'setDefaultTimeout') {
      return (timeout: number) => {
        session.defaultTimeout = timeout;
        for (const p of session.ownedPages) {
          p.setDefaultTimeout(timeout);
        }
      };
    }
    if (prop === 'setDefaultNavigationTimeout') {
      return (timeout: number) => {
        session.defaultNavigationTimeout = timeout;
        for (const p of session.ownedPages) {
          p.setDefaultNavigationTimeout(timeout);
        }
      };
    }
    if (prop === 'isClosed') {
      return () => session.closed;
    }
    if (prop === 'browser') {
      return () => shared.browser();
    }
  }
  function routingOperation(prop: string) {
    if (prop === 'addInitScript') {
      return async (...[script, arg]: Parameters<Page['addInitScript']>) => {
        session.initScripts.push({ script, arg });
        await Promise.all(Array.from(session.ownedPages, (p) => p.addInitScript(script, arg).catch(() => {})));
      };
    }
    if (prop === 'exposeFunction' || prop === 'exposeBinding') {
      return async (name: string, callback: (...args: unknown[]) => unknown) => {
        if (session.bindings.has(name)) {
          throw new Error(`Binding already registered: ${name}`);
        }
        const install: (page: Page) => Promise<Disposable> =
          prop === 'exposeFunction'
            ? (page) => page.exposeFunction(name, callback)
            : (page) =>
                page.exposeBinding(name, (source, ...args: unknown[]) =>
                  callback({ ...source, context: facade }, ...args),
                );
        session.bindings.set(name, install);
        await Promise.all(Array.from(session.ownedPages, install));
      };
    }
    if (prop === 'route') {
      return async (...[url, handler, options]: RouteArgs) => {
        session.routes.push({ url, handler, options });
        await Promise.all(Array.from(session.ownedPages, (p) => p.route(url, handler, options).catch(() => {})));
      };
    }
    if (prop === 'unroute') {
      return async (...[url, handler]: Parameters<Context['unroute']>) => {
        session.routes = session.routes.filter((r) => r.url !== url || (handler && r.handler !== handler));
        await Promise.all(Array.from(session.ownedPages, (p) => p.unroute(url, handler).catch(() => {})));
      };
    }
    if (prop === 'unrouteAll') {
      return async (opts?: Parameters<Context['unrouteAll']>[0]) => {
        session.routes.length = 0;
        await Promise.all(Array.from(session.ownedPages, (p) => p.unrouteAll(opts).catch(() => {})));
      };
    }
  }
  function eventOperation(prop: string) {
    if (prop === 'cookies' || prop === 'addCookies' || prop === 'clearCookies') {
      return session[prop].bind(session);
    }
    if (prop === 'emit') {
      return events.emit.bind(events);
    }
    if (
      prop === 'on' ||
      prop === 'once' ||
      prop === 'off' ||
      prop === 'removeListener' ||
      prop === 'removeAllListeners'
    ) {
      return (event: string, listener: (...args: unknown[]) => void) => {
        events[prop](event, listener);
        return facade;
      };
    }
  }
  if (!isContextFacade(facade)) {
    throw new Error('Missing packed context operations');
  }
  session.facade = facade;
  return facade;
}

function isContextFacade(value: object): value is Context {
  return typeof Reflect.get(value, 'newPage') === 'function' && typeof Reflect.get(value, 'close') === 'function';
}
