import { MessageChannel, parentPort } from 'node:worker_threads';
import { once } from 'node:events';
import { chromium as raw, type LaunchOptions, type Browser } from 'playwright-core';
import { active, info } from './dsl.ts';
import { protect } from './isolation.ts';
import { numeric, type Launch } from './engine.ts';
const roots = numeric('--roots', 1);
function launch(options: Launch['options'], key?: string) {
  const { port1, port2 } = new MessageChannel();
  const ready = Promise.withResolvers<{ endpoint: string; origins?: string[] }>();
  port1.once(
    'message',
    ({ endpoint, origins, error }: { endpoint: string; origins?: string[]; error?: Error }) => {
      if (error) {
        ready.reject(error);
      } else {
        ready.resolve({ endpoint, origins });
      }
    },
  );
  parentPort?.postMessage({ launch: { options, key, port: port2 } }, [port2]);
  async function close() {
    port1.postMessage('close');
    await once(port1, 'message');
    port1.close();
  }
  return ready.promise.then((data) => ({ ...data, close }));
}
export const chromium = new Proxy(raw, {
  get(target, key) {
    if (key === 'launch') {
      return async (options: LaunchOptions = {}) => {
        const data = await launch(options);
        const browser = protect(await raw.connect(data.endpoint));
        browser.once('disconnected', () => void data.close());
        return browser;
      };
    }
    if (key === 'launchServer') {
      return async (options: Launch['options'] = {}) => {
        const { endpoint, close } = await launch(options);
        return { wsEndpoint: () => endpoint, close, kill: close };
      };
    }
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
class BrowserPool {
  pending = new Map<string, Promise<Browser>>();
  origins?: string[];
  async connect(key: string, options: LaunchOptions) {
    const data = await launch(options, key);
    this.origins = data.origins;
    return protect(await raw.connect(data.endpoint));
  }
  async get(options: LaunchOptions = {}): Promise<Browser> {
    const key = JSON.stringify([info().parallelIndex % roots, options]);
    let pending = this.pending.get(key);
    if (!pending) {
      pending = active.exit(() => this.connect(key, options));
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
      this.pending.delete(key);
      return this.get(options);
    }
    return browser;
  }
  async close() {
    await Promise.allSettled([...this.pending.values()].map(async (p) => (await p).close()));
  }
}
export const pool = new BrowserPool();
