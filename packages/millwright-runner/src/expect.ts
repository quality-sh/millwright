import { expect as base, mergeExpects as merge } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import type { Locator, Page } from 'playwright-core';
import { active, info, step, tracking, type ActiveTest } from './dsl.ts';
import { packedURL } from './packed-url.ts';
import { haveScreenshot, matchSnapshot, screenshotStepName, writeAtomicSync, type Matcher } from './snapshots.ts';

function ignored(matcher: Matcher) {
  return { pass: !matcher.isNot, message: () => '' };
}
async function poll(check: () => Promise<boolean>, timeout = info().expectTimeout, intervals = [60, 120, 250]) {
  const end = performance.now() + timeout;
  let i = 0;
  do {
    try {
      if (await check()) {
        return true;
      }
    } catch (error) {
      if (performance.now() >= end) {
        throw error;
      }
    }
    if (performance.now() >= end) {
      break;
    }
    await delay(Math.ceil(Math.min(end - performance.now(), intervals[Math.min(i++, intervals.length - 1)] ?? 100)));
  } while (true);
  return false;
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
  if (!template.children.length) return { lastIndex: 0, test: (actual: string) => !actual.trim() };
  function matches(node: Branch): boolean {
    return subset(template, node) || node.children.some(matches);
  }
  return { lastIndex: 0, test: (actual: string) => matches(tree(actual)) };
}
function shouldUpdateAria(file: string | undefined, isNot: boolean) {
  const mode = info().config.updateSnapshots;
  return Boolean(file && !isNot && (mode === 'all' || mode === 'changed'));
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
  const file = typeof input === 'object' && !(input instanceof RegExp) ? info().resolveSnapshot('aria', input.name).path : undefined;
  if (shouldUpdateAria(file, this.isNot) && file) {
    writeAtomicSync(file, await target.ariaSnapshot());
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
  toMatchSnapshot: matchSnapshot,
  toHaveScreenshot: haveScreenshot,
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
function matcherTitle(key: PropertyKey, subject: unknown, message: unknown, modifiers: string, args: unknown[]) {
  const suffix = key === 'toHaveScreenshot' ? `(${screenshotStepName(args)})` : '';
  const title = matcherLabel(message) ?? `Expect "${modifiers}${String(key)}${suffix}"`;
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
            args,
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
function wrapped<T extends Function>(target: T, soft = false, timeout?: number): T {
  function invoke(args: unknown[], polling = false) {
    const owner = soft ? info() : undefined;
    const ms = timeout ?? active.getStore()?.expectTimeout;
    const configured = ms ? call(target, 'configure', [{ timeout: ms }]) : target;
    const receiver = polling ? Reflect.get(configured, 'poll') : configured;
    return matchers(
      Reflect.apply(receiver, configured, args),
      args[0],
      Object.hasOwn(configured, 'toPass'),
      owner,
      polling ? probe(args) : undefined,
      false,
      args[1],
      ms,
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
