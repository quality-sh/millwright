import { expect as base, mergeExpects as merge } from '@playwright/test';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Page, Locator } from 'playwright-core';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { active, info, type ActiveTest } from './dsl.ts';
const update = process.argv.includes('--update-snapshots') || process.argv.includes('-u');
const counters = new WeakMap<ActiveTest, number>();
function autoName(ext: string) {
  const test = info();
  const n = (counters.get(test) ?? 0) + 1;
  counters.set(test, n);
  return `${test.titlePath.join('-').replace(/[^\w-]/g, '-')}-${n}.${ext}`;
}
async function atomic(path: string, data: string | Buffer) {
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
function snapshot(value: string | Buffer, name: string) {
  const path = info().snapshotPath(name);
  if (update) {
    const tmp = path + '.' + randomUUID();
    try {
      writeFileSync(tmp, value, { mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  let pass = false;
  try {
    pass = readFileSync(path).equals(Buffer.from(value));
  } catch {
    pass = false;
  }
  if (!pass) {
    writeFileSync(info().outputPath('actual', name), value);
  }
  return { pass, message: () => `Snapshot ${path} ${pass ? 'matched' : 'did not match'}` };
}
type Shot = NonNullable<Parameters<Page['screenshot']>[0]> & {
  name?: string;
  maxDiffPixels?: number;
  maxDiffPixelRatio?: number;
  threshold?: number;
};
async function poll(
  check: () => Promise<boolean>,
  timeout = info().expectTimeout,
  intervals = [60, 120, 250],
) {
  const end = Date.now() + timeout;
  let i = 0;
  do {
    try {
      if (await check()) {
        return true;
      }
    } catch (error) {
      if (Date.now() >= end) {
        throw error;
      }
    }
    if (Date.now() >= end) {
      break;
    }
    await delay(Math.min(end - Date.now(), intervals[Math.min(i++, intervals.length - 1)] ?? 100));
  } while (true);
  return false;
}
function compare(a: PNG, b: PNG, options: Shot) {
  const { width, height } = a;
  if (width !== b.width || height !== b.height) {
    return false;
  }
  const pixels = pixelmatch(a.data, b.data, null, width, height, { threshold: options.threshold ?? 0.2 });
  const ratio = options.maxDiffPixelRatio;
  return (
    pixels <=
    Math.min(options.maxDiffPixels ?? (ratio === undefined ? 0 : Infinity), (ratio ?? 1) * width * height)
  );
}
async function screenshot(target: Page | Locator, input: string | Shot = {}, opts: Shot = {}) {
  const options = typeof input === 'string' ? { ...opts, name: input } : input;
  const { name = autoName('png'), maxDiffPixels, maxDiffPixelRatio, threshold, ...capture } = options;
  const path = info().snapshotPath(name);
  const expected = await readFile(path).then(
    (data) => PNG.sync.read(data),
    () => undefined,
  );
  let last: PNG | undefined;
  let bytes = Buffer.alloc(0);
  const timeout = options.timeout ?? info().expectTimeout;
  const end = Date.now() + timeout;
  const pass = await poll(async () => {
    bytes = Buffer.from(
      await target.screenshot({
        animations: 'disabled',
        ...capture,
        type: 'png',
        timeout: Math.max(1, end - Date.now()),
      }),
    );
    const image = PNG.sync.read(bytes);
    const stable = !!last && compare(last, image, options);
    last = image;
    return stable && (update || (!!expected && compare(expected, image, options)));
  }, timeout);
  if (pass && update) {
    await atomic(path, bytes);
  }
  if (!pass) {
    await atomic(info().outputPath('actual', name), bytes);
  }
  return { pass, message: () => `Screenshot ${path} did not match` };
}
function ariaPattern(expected: string) {
  const lines = expected
    .trimEnd()
    .split('\n')
    .filter((l) => l.trim());
  const indent = Math.min(...lines.map((l) => l.search(/\S/)));
  const value = lines.map((l) => l.slice(indent)).join('\n');
  const parts = value.split(/(\/(?:\\.|[^/\n])+\/)/g);
  return new RegExp(
    '^' +
      parts
        .map((s, i) => (i % 2 ? `"?(?:${s.slice(1, -1)})"?` : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('') +
      '$',
  );
}
async function aria(
  target: Locator | Page,
  input: string | RegExp | { name: string; timeout?: number },
  opts: { timeout?: number } = {},
) {
  const file =
    typeof input === 'object' && !(input instanceof RegExp) ? info().snapshotPath(input.name) : undefined;
  if (file && update) {
    await atomic(file, await target.ariaSnapshot());
  }
  const expected = file ? await readFile(file, 'utf8') : input;
  const pattern = expected instanceof RegExp ? expected : ariaPattern(String(expected));
  let actual = '';
  const pass = await poll(
    async () => {
      actual = await target.ariaSnapshot();
      pattern.lastIndex = 0;
      return pattern.test(actual.trim());
    },
    typeof input === 'object' && 'timeout' in input ? input.timeout : opts.timeout,
  );
  return { pass, message: () => `Expected ARIA: ${expected}\nReceived: ${actual}` };
}
const real = base.extend({
  toMatchSnapshot: snapshot,
  toHaveScreenshot: screenshot,
  toMatchAriaSnapshot: aria,
});
type Probe = { fn: Function; options: { timeout?: number; intervals?: number[] } };
function probe(args: unknown[]): Probe {
  const [fn, opts] = args;
  if (typeof fn !== 'function') {
    throw Error('Expected poll callback');
  }
  return { fn, options: opts && typeof opts === 'object' ? Object.fromEntries(Object.entries(opts)) : {} };
}
function ok({ fn, options }: Probe, negated: boolean) {
  return async () => {
    if (!(await poll(async () => (await fn()).ok() !== negated, options.timeout, options.intervals))) {
      throw Error('Timed out polling toBeOK');
    }
  };
}
function method(
  receiver: object,
  key: PropertyKey,
  subject: unknown,
  check: Probe | undefined,
  negated: boolean,
): unknown {
  if (key === 'toBeOK' && check) {
    return ok(check, negated);
  }
  if (subject == null && ['toHaveURL', 'toBeVisible'].includes(String(key))) {
    return () => {
      throw Error(
        `${String(key)} can be only used with ${key === 'toHaveURL' ? 'Page' : 'Locator'} object, was called with ${subject}`,
      );
    };
  }
  return Reflect.get(receiver, key);
}
function matchers(
  target: object,
  subject: unknown,
  owner?: ActiveTest,
  check?: Probe,
  negated = false,
): object {
  return new Proxy(target, {
    get(receiver, key) {
      const value = method(receiver, key, subject, check, negated);
      if (typeof value === 'object' && value) {
        return matchers(value, subject, owner, check, negated || key === 'not');
      }
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        try {
          const result: unknown = Reflect.apply(value, receiver, args);
          return owner && result instanceof Promise ? result.catch((e) => owner.record(e)) : result;
        } catch (e) {
          if (!owner) {
            throw e;
          }
          owner.record(e);
        }
      };
    },
  });
}
function call(target: Function, key: string, args: unknown[]): Function {
  const fn: unknown = Reflect.get(target, key);
  if (typeof fn !== 'function') {
    throw Error('Missing ' + key);
  }
  const value: unknown = Reflect.apply(fn, target, args);
  if (typeof value !== 'function') {
    throw Error('Invalid ' + key);
  }
  return value;
}
function wrapped<T extends Function>(target: T, soft = false, timeout?: number): T {
  function invoke(args: unknown[], polling = false) {
    const owner = soft ? info() : undefined;
    const ms = timeout ?? active.getStore()?.expectTimeout;
    const configured = ms ? call(target, 'configure', [{ timeout: ms }]) : target;
    const receiver = polling ? Reflect.get(configured, 'poll') : configured;
    return matchers(
      Reflect.apply(receiver, configured, args),
      args[0],
      owner,
      polling ? probe(args) : undefined,
    );
  }
  return new Proxy(target, {
    apply: (_, __, args) => invoke(args),
    get(obj, key) {
      if (key === 'soft') {
        return wrapped(obj, true, timeout);
      }
      if (key === 'poll') {
        return (...args: unknown[]) => invoke(args, true);
      }
      if (key === 'extend') {
        return (...args: unknown[]) => wrapped(call(obj, key, args), soft, timeout);
      }
      if (key === 'configure') {
        return ({ soft: flag = soft, timeout: ms = timeout, ...opts } = {}) =>
          wrapped(call(obj, key, [opts]), flag, ms);
      }
      return Reflect.get(obj, key);
    },
  });
}
export const expect = wrapped(real);
export function mergeExpects(...args: Parameters<typeof merge>) {
  return wrapped(merge(...args));
}
