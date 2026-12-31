import { expect } from '@playwright/test';
import type { Page } from 'playwright-core';

type Expected = string | RegExp | ((url: URL) => boolean) | { test(url: string): boolean };
type Options = { ignoreCase?: boolean; signal?: AbortSignal; timeout?: number };
type View = { page: Page; base: string; visible: (url: string) => string };
const views = new WeakMap<object, View>();

export function registerURL(facade: Page, view: View) {
  views.set(facade, view);
}

function matches(input: Expected, base: string, ignoreCase?: boolean) {
  if (typeof input === 'function') return input;
  if (typeof input === 'string') {
    const expected = new URL(input, base).href;
    return (url: URL) => ignoreCase ? url.href.toLowerCase() === expected.toLowerCase() : url.href === expected;
  }
  if (!(input instanceof RegExp)) return (url: URL) => input.test(url.href);
  const flags = input.flags.replace('i', '') + ((ignoreCase ?? input.ignoreCase) ? 'i' : '');
  const pattern = new RegExp(input.source, flags);
  return (url: URL) => {
    pattern.lastIndex = 0;
    return pattern.test(url.href);
  };
}

export function packedURL(subject: unknown, negated: boolean, message: unknown, timeout?: number) {
  const view = subject instanceof Object && views.get(subject);
  if (!view) return;
  const label = message && typeof message === 'object' && 'message' in message ? message.message : message;
  return async (input: Expected, options: Options = {}) => {
    const test = matches(input, view.base, options.ignoreCase);
    const assertion = expect(view.page, typeof label === 'string' ? label : undefined);
    try {
      await (negated ? assertion.not : assertion).toHaveURL(url => test(new URL(view.visible(url.href))), {
        signal: options.signal,
        timeout: options.timeout ?? timeout,
      });
    } catch (error) {
      if (error instanceof Error) {
        const expected = typeof input === 'function' ? 'predicate' : String(input);
        error.message += `\nExpected URL: ${negated ? 'not ' : ''}${expected}\nReceived URL: ${view.visible(view.page.url())}`;
      }
      throw error;
    }
  };
}
