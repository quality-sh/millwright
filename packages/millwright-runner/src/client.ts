import { MessageChannel, parentPort } from 'node:worker_threads';
import {
  chromium as raw,
  firefox as ff,
  webkit as wk,
  request as api,
  type LaunchOptions,
  type Browser,
  type BrowserType,
} from 'playwright-core';
import { active, info, type ActiveTest } from './dsl.ts';
import { applyTimeouts, observe, protect, checkOptions } from './isolation.ts';
import { numeric, type Launch } from './engine.ts';
const roots = numeric('--roots', 1);
function launch(options: Launch['options'], key?: string) {
  const { port1, port2 } = new MessageChannel();
  const ready = Promise.withResolvers<{ endpoint: string; origins?: string[] }>();
  const closed = Promise.withResolvers<void>();
  port1.once('close', () => {
    ready.reject(Error('Browser launch channel closed'));
    closed.resolve();
  });
  port1.once(
    'message',
    ({ endpoint, origins, error }: { endpoint: string; origins?: string[]; error?: Error }) => {
      if (error) {
        port1.close();
        ready.reject(error);
      } else {
        ready.resolve({ endpoint, origins });
      }
    },
  );
  parentPort?.postMessage({ launch: { options, key, port: port2 } }, [port2]);
  async function stop() {
    const acknowledged = () => port1.close();
    port1.once('message', acknowledged);
    port1.postMessage('close');
    await closed.promise;
    port1.off('message', acknowledged);
  }
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= stop());
  return ready.promise.then((data) => ({ ...data, close }));
}
class Disconnected extends Error {}
async function connect(data: Awaited<ReturnType<typeof launch>>, retire = data.close) {
  let browser: Browser;
  try {
    browser = protect(await raw.connect(data.endpoint));
  } catch (error) {
    await data.close();
    throw error;
  }
  if (!browser.isConnected()) {
    await retire();
    throw new Disconnected('Browser disconnected during connection');
  }
  browser.once('disconnected', () => void retire());
  return browser;
}
export const launchDefaults = new WeakMap<ActiveTest, LaunchOptions>();
function defaults() {
  const owner = active.getStore();
  return owner && launchDefaults.get(owner);
}
async function launchChromium(options: LaunchOptions = {}) {
  const settings = { ...defaults(), ...options };
  const data = await launch(settings);
  const browser = await connect(data);
  pool.custom.set(browser, settings);
  return browser;
}
function browserType(type: BrowserType) {
  return new Proxy(type, {
    get(target, key) {
      if (target === raw && key === 'launch') {
        return launchChromium;
      }
      if (target === raw && key === 'launchServer') {
        return async (options: Launch['options'] = {}) => {
          const { endpoint, close } = await launch({ ...defaults(), ...options });
          return { wsEndpoint: () => endpoint, close, kill: close };
        };
      }
      if (key === 'launchPersistentContext') {
        return async (...args: Parameters<BrowserType['launchPersistentContext']>) => {
          args[1] = { ...defaults(), ...args[1] };
          args.forEach(checkOptions);
          const context = protect(await target.launchPersistentContext(...args));
          const owner = active.getStore();
          if (owner) {
            applyTimeouts(context, owner);
            await observe.get(owner)?.(context);
          }
          return context;
        };
      }
      const value = Reflect.get(target, key);
      if (['launch', 'launchServer', 'connect', 'connectOverCDP'].includes(String(key))) {
        return async (...args: unknown[]) => {
          if (key === 'launch' || key === 'launchServer') args[0] = Object.assign({}, defaults(), args[0]);
          args.forEach(checkOptions);
          const result = await Reflect.apply(value, target, args);
          return key === 'launchServer' ? result : protect(result);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
export const chromium = browserType(raw);
export const firefox = browserType(ff);
export const webkit = browserType(wk);
export const request = new Proxy(api, {
  get(target, key) {
    if (key === 'newContext') {
      return async (options: Parameters<typeof api.newContext>[0]) => {
        checkOptions(options);
        return api.newContext(options);
      };
    }
    return Reflect.get(target, key);
  },
});
class BrowserPool {
  pending = new Map<string, Promise<Browser>>();
  retiring = new Map<string, Promise<void>>();
  profiles = new WeakMap<Browser, LaunchOptions>();
  custom = new WeakMap<Browser, LaunchOptions>();
  origins?: string[];
  async connect(key: string, root: string, options: LaunchOptions, retry = true): Promise<Browser> {
    await this.retiring.get(key);
    const data = await launch(options, root);
    this.origins = data.origins;
    try {
      return await connect(data, () => {
        const done = data.close().catch(() => {}).finally(() => {
          if (this.retiring.get(key) === done) this.retiring.delete(key);
        });
        this.retiring.set(key, done);
        return done;
      });
    } catch (error) {
      const transient = error instanceof Disconnected ||
        (error instanceof Error && /socket hang up|ECONNREFUSED|ECONNRESET/.test(error.message));
      if (!retry || !transient) throw error;
      return this.connect(key, root, options, false);
    }
  }
  async shared(browser: Browser) {
    const options = this.profiles.get(browser);
    return options ? this.get(options, true, 'packed') : browser;
  }
  // @provenance rule: rule_mw_pool_crash_respawn
  async get(options: LaunchOptions = {}, retry = true, owner: number | 'packed' = info().parallelIndex): Promise<Browser> {
    const root = JSON.stringify([info().parallelIndex % roots, options]);
    const key = `${owner}:${root}`;
    let pending = this.pending.get(key);
    if (!pending) {
      pending = active.exit(() => this.connect(key, root, options));
      this.pending.set(key, pending);
      const forget = () => {
        if (this.pending.get(key) === pending) {
          this.pending.delete(key);
        }
      };
      pending.then((b) => b.once('disconnected', forget), forget);
    }
    const browser = await pending;
    if (!browser.isConnected()) {
      if (this.pending.get(key) === pending) {
        this.pending.delete(key);
      }
      if (!retry) throw new Disconnected('Browser disconnected during acquisition');
      return this.get(options, false, owner);
    }
    this.profiles.set(browser, options);
    return browser;
  }
  async close() {
    await Promise.allSettled([...this.pending.values()].map(async (p) => (await p).close()));
    await Promise.allSettled(this.retiring.values());
  }
}
export const pool = new BrowserPool();
