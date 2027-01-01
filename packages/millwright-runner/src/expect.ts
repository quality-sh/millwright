import { expect as base, mergeExpects as merge } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { active, info, step, tracking, type ActiveTest } from './dsl.ts';
import { packedURL } from './packed-url.ts';
import { matchAriaSnapshot } from './aria.ts';
import { haveScreenshot, matchSnapshot, screenshotStepName } from './snapshots.ts';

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
const real = base.extend({
  toMatchSnapshot: matchSnapshot,
  toHaveScreenshot: haveScreenshot,
  toMatchAriaSnapshot: matchAriaSnapshot,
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
