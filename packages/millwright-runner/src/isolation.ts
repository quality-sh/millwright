import { flags } from './flags.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContextOptions, Browser, Page, BrowserContext } from 'playwright-core';
import { active, step, caller, tracking, workerExit, type ActiveTest } from './dsl.ts';
import { testIdAttribute, testIdSelector } from './test-ids.ts';
export const loadingEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>();
export const exitedWorkers = new WeakSet<NodeJS.ProcessEnv>();
export function isolateEnv() {
  const exit = process.exit;
  process.exit = (code): never => {
    const owner = active.getStore();
    if (!owner) {
      return exit(code);
    }
    const error = workerExit(code ?? 0);
    exitedWorkers.add(owner.env);
    owner.interrupt(error);
    throw error;
  };
  const base = process.env;
  const current = () => active.getStore()?.env ?? loadingEnv.getStore() ?? base;
  process.env = new Proxy(
    {},
    {
      get: (_, k) => Reflect.get(current(), k),
      set: (_, k, v) => Reflect.set(current(), k, String(v)),
      has: (_, k) => Reflect.has(current(), k),
      deleteProperty: (_, k) => Reflect.deleteProperty(current(), k),
      ownKeys: () => Reflect.ownKeys(current()),
      getOwnPropertyDescriptor: (_, k) => Reflect.getOwnPropertyDescriptor(current(), k),
      defineProperty: (_, k, d) => Reflect.defineProperty(current(), k, d),
    },
  );
}
export function validate(options?: BrowserContextOptions) {
  if (flags.includes('--strict-isolation') && (options?.ignoreHTTPSErrors || options?.clientCertificates?.length)) {
    throw Error('Strict isolation disallows ignoreHTTPSErrors and clientCertificates');
  }
}
export function checkOptions(value: unknown) {
  if (!value || typeof value !== 'object') {
    return;
  }
  validate(Object.fromEntries(Object.entries(value)));
  if (
    flags.includes('--strict-isolation') &&
    'args' in value &&
    Array.isArray(value.args) &&
    value.args.some((a) => /^--(?:ignore-certificate-errors(?:-spki-list)?|allow-insecure-localhost)(?:=|$)/.test(a))
  ) {
    throw Error('Strict isolation disallows insecure browser arguments');
  }
}
const register = new Set([
  'on',
  'once',
  'addListener',
  'prependListener',
  'prependOnceListener',
  'route',
  'routeWebSocket',
  'exposeFunction',
  'exposeBinding',
]);
const remove = new Set(['off', 'removeListener', 'unroute']);
const waits = new Set(['waitForEvent', 'waitForRequest', 'waitForResponse']);
const facades = new WeakMap<object, object>();
function contextDefaults(target: object, args: unknown[]) {
  checkOptions(args[0]);
  if (!('contexts' in target)) return;
  const use = active.getStore()?.project.use;
  const baseURL = use?.baseURL ?? use?.contextOptions?.baseURL;
  if (typeof baseURL !== 'string' || !baseURL) return;
  const options = args[0] ?? {};
  if (typeof options === 'object' && !('baseURL' in options)) args[0] = { ...options, baseURL };
}
function pageEvent(event: unknown) {
  return event === 'page' || event === 'popup';
}
function eventArgs(method: string, event: unknown, args: unknown[]) {
  if (method === 'exposeBinding') {
    const source = args[0];
    if (source && typeof source === 'object') {
      args[0] = Object.fromEntries(
        Object.entries(source).map(([k, v]) => [k, wrap(v)]),
      );
    }
  } else if (pageEvent(event) && !method.startsWith('expose') && args[0] instanceof Object) {
    const page = args[0], current = active.getStore();
    args[0] = wrap(page);
    if (current && pageObject(page)) void observe.get(current)?.(wrap(page.context()), wrap(page), false).catch(e => current.record(e));
  } else if (method !== 'exposeFunction') return args.map(objectResult);
  return args;
}
const owners = new WeakMap<object, number>();
const ownedPages = new WeakSet<object>();
export function applyTimeouts(context: BrowserContext, owner: ActiveTest) {
  const limits = owner.contextTimeouts;
  if (!limits) return;
  context.setDefaultTimeout(limits.action);
  context.setDefaultNavigationTimeout(limits.navigation);
}
export const observe = new WeakMap<object, (context: BrowserContext, page?: Page, owned?: boolean) => Promise<void>>();
function contextObject(value: object): value is BrowserContext {
  return 'pages' in value && 'tracing' in value;
}
function pageObject(value: object): value is Page {
  return 'context' in value && typeof value.context === 'function';
}
async function created(method: string, value: unknown, owned: boolean) {
  if (!(value instanceof Object)) return value;
  const current = active.getStore();
  const result = wrap(value);
  if (current && method === 'newContext' && contextObject(value)) {
    applyTimeouts(value, current);
    owners.set(value, current.workerIndex);
    await observe.get(current)?.(wrap(value));
  }
  if (current && (method === 'newPage' || method === 'waitForEvent') && pageObject(value)) {
    if (owned) {
      ownedPages.add(value);
      applyTimeouts(value.context(), current);
    }
    owners.set(value.context(), current.workerIndex);
    await observe.get(current)?.(wrap(value.context()), wrap(value), owned);
  }
  return result;
}
const collections = new Set([
  'frames', 'childFrames', 'all', 'requests', 'consoleMessages', 'elementHandles', '$$', 'getProperties',
]);
function output(method: string, event: unknown, result: unknown, target: object): unknown {
  if ((method === 'browser' || method === 'context') && result instanceof Object) {
    return wrap(result);
  }
  if (['newContext', 'newPage', 'opener'].includes(method) || (method === 'waitForEvent' && pageEvent(event))) {
    return Promise.resolve(result).then((v) => created(method, v, method === 'newPage' && !contextObject(target)));
  }
  if (['pages', 'contexts'].includes(method) && Array.isArray(result)) {
    const owner = active.getStore()?.workerIndex;
    return result.filter((v) => method === 'pages' || owners.get(v) === owner).map(wrap);
  }
  const convert = collections.has(method) ? collectionResult : objectResult;
  return result instanceof Promise ? result.then(convert) : convert(result);
}
function collectionResult(result: unknown) {
  if (result instanceof Map) return new Map([...result].map(([key, value]) => [key, objectResult(value)]));
  return Array.isArray(result) ? result.map(objectResult) : objectResult(result);
}
const handleMethods = ['getByTestId', 'frame', 'request', 'asElement', 'element', 'page'];
function objectResult(result: unknown) {
  if (!result || typeof result !== 'object') return result;
  const existing = facades.get(result);
  if (existing) return existing;
  return handleMethods.some(key => typeof Reflect.get(result, key) === 'function') ? wrap(result) : result;
}
export const beforeClose = new WeakMap<object, () => Promise<void>>();
export const tracingOwners = new WeakSet<object>();
function managedTracing(tracing: object) {
  return new Proxy(tracing, {
    get(target, key) {
      if (['start', 'stop', 'startChunk', 'stopChunk'].includes(String(key)))
        return async () => {
          throw Error(
            'Tracing is already started by the test runner. Set trace to "off" to use context.tracing manually.',
          );
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
function formatGotoTarget(arg: unknown): string {
  const url = String(arg);
  if (url.startsWith('data:')) return 'data:';
  const base = active.getStore()?.project.baseURL;
  if (typeof base === 'string' && base) {
    try {
      const parsed = new URL(url);
      if (parsed.origin === new URL(base).origin) return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return url;
    }
  }
  return url;
}
function apiTitle(method: string, arg: unknown, obj: object) {
  if (method === 'newPage' && !contextObject(obj)) return 'Create page';
  if (method === 'goto') return `Navigate to "${formatGotoTarget(arg)}"`;
  if ('elementHandle' in obj && ['click', 'fill', 'press', 'check', 'uncheck'].includes(method)) return method[0].toUpperCase() + method.slice(1) + ' ' + obj;
  if (method === 'click') return `Click locator('${arg}')`;
  if (method === 'waitForEvent') return `Wait for event "${arg}"`;
  if (method === 'setContent') return 'Set content';
  if (method === 'close' && pageObject(obj)) return ownedPages.has(obj) ? 'Close context' : 'Close page';
}
function wrap<T extends object>(target: T): T;
function wrap(target: object): object {
  const existing = facades.get(target);
  if (existing) {
    return existing;
  }
  const listeners = new WeakMap<Function, Map<unknown, Function>>();
  function handler(method: string, event: unknown, fn: Function) {
    const table = listeners.get(fn) ?? new Map<unknown, Function>();
    if (remove.has(method)) {
      return table.get(event) ?? fn;
    }
    const resume = AsyncLocalStorage.snapshot();
    const owner = active.getStore();
    const bound = (...args: unknown[]) =>
      resume(() => {
        const invoke = () => Reflect.apply(fn, proxy, eventArgs(method, event, args));
        if (method !== 'route' || !owner) {
          return invoke();
        }
        return Promise.resolve()
          .then(invoke)
          .catch((e) => owner.deadline.reject(e));
      });
    if (register.has(method)) {
      listeners.set(fn, table);
      table.set(event, bound);
    }
    return bound;
  }
  function bind(method: string, args: unknown[]) {
    const event = args[0];
    if ((register.has(method) || remove.has(method)) && typeof args[1] === 'function') {
      args[1] = handler(method, event, args[1]);
    }
    if (!waits.has(method)) {
      return;
    }
    const i = method === 'waitForEvent' ? 1 : 0;
    const value = args[i];
    if (typeof value === 'function') {
      args[i] = handler(method, event, value);
    } else if (value && typeof value === 'object' && 'predicate' in value && typeof value.predicate === 'function') {
      args[i] = { ...value, predicate: handler(method, event, value.predicate) };
    }
  }
  const proxy = new Proxy(target, {
    get(obj, key) {
      const value: unknown = Reflect.get(obj, key);
      if (key === 'tracing' && value instanceof Object && tracingOwners.has(proxy)) return managedTracing(value);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        if (key === 'newContext' || key === 'newPage') {
          contextDefaults(obj, args);
        }
        const invoke = () => {
          if (key === 'getByTestId' && 'locator' in obj && typeof obj.locator === 'function') {
            const attribute = testIdAttribute();
            const id = args[0];
            if (attribute && attribute !== 'data-testid' && (typeof id === 'string' || id instanceof RegExp))
              return wrap(obj.locator(testIdSelector(attribute, id)));
          }
          if (key === 'close' && beforeClose.has(proxy)) {
            return beforeClose.get(proxy)!().finally(() => Reflect.apply(value, obj, args));
          }
          bind(String(key), args);
          return output(String(key), args[0], Reflect.apply(value, obj, args), obj);
        };
        const title = tracking() && apiTitle(String(key), args[0], obj);
        return title ? step(title, 'pw:api', invoke, caller()) : invoke();
      };
    },
  });
  facades.set(target, proxy);
  facades.set(proxy, proxy);
  return proxy;
}
export function protect<T extends Browser | BrowserContext | Page>(browser: T): T;
export function protect(browser: unknown): object;
export function protect(browser: unknown) {
  if (!browser || typeof browser !== 'object') {
    throw Error('Missing browser');
  }
  return wrap(browser);
}
