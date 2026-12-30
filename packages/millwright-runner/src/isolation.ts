import { flags } from './flags.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContextOptions, Browser, Page, BrowserContext } from 'playwright-core';
import { active } from './dsl.ts';
export const loadingEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>();
export function isolateEnv() {
  const exit = process.exit;
  process.exit = (code): never => {
    const owner = active.getStore();
    if (!owner) {
      return exit(code);
    }
    const error = Error(`Worker exited unexpectedly (${code ?? 0})`);
    owner.deadline.reject(error);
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
  if (
    flags.includes('--strict-isolation') &&
    (options?.ignoreHTTPSErrors || options?.clientCertificates?.length)
  ) {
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
    value.args.some((a) =>
      /^--(?:ignore-certificate-errors(?:-spki-list)?|allow-insecure-localhost)(?:=|$)/.test(a),
    )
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
function pageEvent(event: unknown) {
  return event === 'page' || event === 'popup';
}
function eventArgs(method: string, event: unknown, args: unknown[]) {
  if (method === 'exposeBinding') {
    const source = args[0];
    if (source && typeof source === 'object') {
      args[0] = Object.fromEntries(
        Object.entries(source).map(([k, v]) => [k, k === 'page' || k === 'context' ? wrap(v) : v]),
      );
    }
  } else if (pageEvent(event) && !method.startsWith('expose') && args[0] instanceof Object) {
    args[0] = wrap(args[0]);
  }
  return args;
}
const owners = new WeakMap<object, number>();
function created(method: string, value: unknown) {
  if (!(value instanceof Object)) return value;
  const owner = active.getStore()?.workerIndex;
  if (owner !== undefined) {
    if (method === 'newContext') owners.set(value, owner);
    if (method === 'newPage' && 'context' in value && typeof value.context === 'function') {
      owners.set(value.context(), owner);
    }
  }
  return wrap(value);
}
function output(method: string, event: unknown, result: unknown): unknown {
  if ((method === 'browser' || method === 'context') && result instanceof Object) {
    return wrap(result);
  }
  if (['newContext', 'newPage', 'opener'].includes(method) || (method === 'waitForEvent' && pageEvent(event))) {
    return Promise.resolve(result).then((v) => created(method, v));
  }
  if (['pages', 'contexts'].includes(method) && Array.isArray(result)) {
    const owner = active.getStore()?.workerIndex;
    return result.filter(v => method === 'pages' || owners.get(v) === owner).map(wrap);
  }
  return result instanceof Object ? (facades.get(result) ?? result) : result;
}
export const beforeClose = new WeakMap<object, () => Promise<void>>();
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
    } else if (
      value &&
      typeof value === 'object' &&
      'predicate' in value &&
      typeof value.predicate === 'function'
    ) {
      args[i] = { ...value, predicate: handler(method, event, value.predicate) };
    }
  }
  const proxy = new Proxy(target, {
    get(obj, key) {
      const value: unknown = Reflect.get(obj, key);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        if (key === 'newContext' || key === 'newPage') {
          checkOptions(args[0]);
        }
        if (key === 'close' && beforeClose.has(proxy)) {
          return beforeClose.get(proxy)!().finally(() => Reflect.apply(value, obj, args));
        }
        bind(String(key), args);
        const result = Reflect.apply(value, obj, args);
        return output(String(key), args[0], result);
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
