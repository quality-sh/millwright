import { flags } from './flags.ts';
import { expect as base, mergeExpects as merge } from '@playwright/test';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Page, Locator } from 'playwright-core';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { active, info, step, tracking, type ActiveTest } from './dsl.ts';
import { packedURL } from './packed-url.ts';
const update = flags.includes('--update-snapshots') || flags.includes('-u');

type Matcher = { isNot: boolean };
function ignored(matcher: Matcher) {
  return { pass: !matcher.isNot, message: () => '' };
}
const counters = new WeakMap<ActiveTest, number>();
function autoName(ext: string) {
  const test = info();
  const n = (counters.get(test) ?? 0) + 1;
  counters.set(test, n);
  return `${test.titlePath
    .slice(2)
    .join('-')
    .replace(/[^\w-]/g, '-')}-${n}.${ext}`;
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
function snapshot(this: Matcher, value: string | Buffer, name = autoName(typeof value === 'string' ? 'txt' : 'bin')) {
  if (info().project.ignoreSnapshots) {
    return ignored(this);
  }
  const path = info().snapshotPath(name);
  if (update && !this.isNot) {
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
async function poll(check: () => Promise<boolean>, timeout = info().expectTimeout, intervals = [60, 120, 250]) {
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
    pixels <= Math.min(options.maxDiffPixels ?? (ratio === undefined ? 0 : Infinity), (ratio ?? 1) * width * height)
  );
}
function shotOptions(input: string | Shot, opts: Shot) {
  return typeof input === 'string' ? { ...opts, name: input } : input;
}
function announce(expected: unknown, path: string) {
  if (!expected) {
    console.log(`A snapshot doesn't exist at ${path}, writing actual`);
  }
}
async function screenshot(this: Matcher, target: Page | Locator, input: string | Shot = {}, opts: Shot = {}) {
  if (info().project.ignoreSnapshots) {
    return ignored(this);
  }
  const negative = this.isNot;
  const write = update && !negative;
  const options = shotOptions(input, opts);
  const { name = autoName('png'), maxDiffPixels, maxDiffPixelRatio, threshold, ...capture } = options;
  const path = info().snapshotPath(name);
  const expected = await readFile(path).then(
    (data) => PNG.sync.read(data),
    () => undefined,
  );
  if (!(expected || write)) {
    return { pass: negative, message: () => `Missing screenshot baseline ${path}` };
  }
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
    return stable && (write || (!!expected && compare(expected, image, options) !== negative));
  }, timeout);
  if (pass && write) {
    announce(expected, path);
    await atomic(path, bytes);
  }
  if (!pass) {
    await atomic(info().outputPath('actual', name), bytes);
  }
  return { pass: pass !== negative, message: () => `Unexpected screenshot comparison: ${path}` };
}
type Branch = { label: string; children: Branch[]; indent: number };
function tree(text: string) {
  const root: Branch = { label: '', children: [], indent: -1 };
  const stack = [root];
  for (const line of text.split('\n')) {
    const indent = line.search(/\S/);
    if (indent < 0) {
      continue;
    }
    while (stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const node = { label: line.trim().replace(/:$/, ''), children: [], indent };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}
function labelMatches(expected: string, actual: string) {
  const match = expected.match(/^(.*?)\/((?:\\.|[^/])+)\/([dgimsuvy]*)(.*)$/);
  if (!match) {
    return actual === expected || actual.startsWith(expected + ' ') || actual.startsWith(expected + ':');
  }
  const [, prefix, pattern, flags, suffix] = match;
  if (!actual.startsWith(prefix) || !actual.endsWith(suffix)) {
    return false;
  }
  const value = actual.slice(prefix.length, actual.length - suffix.length).replace(/^"|"$/g, '');
  return new RegExp(pattern, flags).test(value);
}
function subset(expected: Branch, actual: Branch) {
  let index = 0;
  for (const child of actual.children) {
    const next = expected.children[index];
    if (!next) {
      break;
    }
    if (labelMatches(next.label, child.label) && subset(next, child)) {
      index++;
    }
  }
  return index === expected.children.length;
}
function ariaPattern(expected: string) {
  const template = tree(expected);
  function matches(node: Branch): boolean {
    return subset(template, node) || node.children.some(matches);
  }
  return { lastIndex: 0, test: (actual: string) => matches(tree(actual)) };
}
async function aria(
  this: Matcher,
  target: Locator | Page,
  input: string | RegExp | { name: string; timeout?: number },
  opts: { timeout?: number } = {},
) {
  if (info().project.ignoreSnapshots) {
    return ignored(this);
  }
  const file = typeof input === 'object' && !(input instanceof RegExp) ? info().snapshotPath(input.name) : undefined;
  if (file && update && !this.isNot) {
    await atomic(file, await target.ariaSnapshot());
  }
  const expected = file ? await readFile(file, 'utf8') : input;
  const pattern = expected instanceof RegExp ? expected : ariaPattern(String(expected));
  let actual = '';
  const pass = await poll(
    async () => {
      actual = await target.ariaSnapshot();
      pattern.lastIndex = 0;
      return pattern.test(actual.trim()) !== this.isNot;
    },
    typeof input === 'object' && 'timeout' in input ? input.timeout : opts.timeout,
  );
  return { pass: pass !== this.isNot, message: () => `Expected ARIA: ${expected}\nReceived: ${actual}` };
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
function toPassOptions(options: Probe['options']) {
  const test = info();
  const remaining = test.remaining;
  const configured = test.project.toPass;
  const limit = options.timeout ?? configured?.timeout ?? 0;
  const intervals = options.intervals ?? configured?.intervals;
  if (!remaining) return { timeout: limit, intervals };
  const available = remaining - 250;
  if (available <= 0) throw Error(`Test timeout of ${test.timeout}ms exceeded`);
  return { timeout: limit ? Math.min(limit, available) : available, intervals };
}
function method(
  receiver: object,
  key: PropertyKey,
  subject: unknown,
  check: Probe | undefined,
  negated: boolean,
): unknown {
  if (key === 'toPass' && typeof subject === 'function') {
    return async (options: Probe['options'] = {}) =>
      Reflect.apply(Reflect.get(receiver, key), receiver, [toPassOptions(options)]);
  }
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
function matcherLabel(message: unknown) {
  const label = typeof message === 'object' && message && 'message' in message ? message.message : message;
  return typeof label === 'string' ? label : undefined;
}
function matcherTitle(key: PropertyKey, subject: unknown, message: unknown, modifiers: string) {
  const title = matcherLabel(message) ?? `Expect "${modifiers}${String(key)}"`;
  if (subject instanceof Object && 'elementHandle' in subject && 'locator' in subject) return `${title} ${subject}`;
  return title;
}
function matchers(
  target: object,
  subject: unknown,
  customToPass: boolean,
  owner?: ActiveTest,
  check?: Probe,
  negated = false,
  message?: unknown,
  timeout?: number,
): object {
  return new Proxy(target, {
    get(receiver, key) {
      const url = key === 'toHaveURL' ? packedURL(subject, negated, matcherLabel(message), timeout) : undefined;
      const value = key === 'toPass' && customToPass ? Reflect.get(receiver, key) : url ?? method(receiver, key, subject, check, negated);
      if (typeof value === 'object' && value) {
        return matchers(value, subject, customToPass, owner, check, negated || key === 'not', message, timeout);
      }
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        try {
          if (!owner && !tracking()) return Reflect.apply(value, receiver, args);
          const title = matcherTitle(
            key,
            subject,
            message,
            `${owner ? 'soft ' : ''}${check ? 'poll ' : ''}${negated ? 'not ' : ''}`,
          );
          const result: unknown = step(title, 'expect', () => Reflect.apply(value, receiver, args));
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
const overridesToPass = new WeakSet<Function>();
function wrapped<T extends Function>(target: T, soft = false, timeout?: number, customToPass = false): T {
  function invoke(args: unknown[], polling = false) {
    const owner = soft ? info() : undefined;
    const ms = timeout ?? active.getStore()?.expectTimeout;
    const configured = ms ? call(target, 'configure', [{ timeout: ms }]) : target;
    const receiver = polling ? Reflect.get(configured, 'poll') : configured;
    return matchers(
      Reflect.apply(receiver, configured, args),
      args[0],
      customToPass,
      owner,
      polling ? probe(args) : undefined,
      false,
      args[1],
      ms,
    );
  }
  const result = new Proxy(target, {
    apply: (_, __, args) => invoke(args),
    get(obj, key) {
      if (key === 'soft') {
        return wrapped(obj, true, timeout, customToPass);
      }
      if (key === 'poll') {
        return (...args: unknown[]) => invoke(args, true);
      }
      if (key === 'extend') {
        return (extensions: object) => wrapped(call(obj, key, [extensions]), soft, timeout,
          customToPass || Object.hasOwn(extensions, 'toPass'));
      }
      if (key === 'configure') {
        return ({ soft: flag = soft, timeout: ms = timeout, ...opts } = {}) =>
          wrapped(call(obj, key, [opts]), flag, ms, customToPass);
      }
      return Reflect.get(obj, key);
    },
  });
  if (customToPass) overridesToPass.add(result);
  return result;
}
export const expect = wrapped(real);
export function mergeExpects(...args: Parameters<typeof merge>) {
  return wrapped(merge(...args), false, undefined, args.some(arg => overridesToPass.has(arg)));
}
