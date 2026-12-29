import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContextOptions, Browser, Page, BrowserContext } from 'playwright-core';
import { active } from './dsl.ts';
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
  const current = () => active.getStore()?.env ?? base;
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
    process.argv.includes('--strict-isolation') &&
    (options?.ignoreHTTPSErrors || options?.clientCertificates?.length)
  ) {
    throw Error('Strict isolation disallows ignoreHTTPSErrors and clientCertificates');
  }
}
const register = new Set(['on', 'once', 'addListener', 'route']);
const remove = new Set(['off', 'removeListener', 'unroute']);
const facades = new WeakMap<object, object>();
function wrap<T extends Browser | BrowserContext | Page>(target: T): T {
  const listeners = new WeakMap<Function, Function>();
  function handler(method: string, fn: Function) {
    if (remove.has(method)) {
      return listeners.get(fn) ?? fn;
    }
    if (!register.has(method)) {
      return fn;
    }
    const resume = AsyncLocalStorage.snapshot();
    const bound = (...args: unknown[]) => resume(() => Reflect.apply(fn, proxy, args));
    listeners.set(fn, bound);
    return bound;
  }
  const proxy = new Proxy(target, {
    get(obj, key) {
      const value: unknown = Reflect.get(obj, key);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        if (key === 'newContext' || key === 'newPage') {
          validateContext(args[0]);
        }
        if (typeof args[1] === 'function') {
          args[1] = handler(String(key), args[1]);
        }
        const result = Reflect.apply(value, obj, args);
        if (key === 'newContext' || key === 'newPage') {
          return Promise.resolve(result).then(wrap);
        }
        return facades.get(result) ?? result;
      };
    },
  });
  facades.set(target, proxy);
  return proxy;
}
function validateContext(value: unknown) {
  if (value && typeof value === 'object') {
    validate(Object.fromEntries(Object.entries(value)));
  }
}
export const protect = (browser: Browser) => wrap(browser);
