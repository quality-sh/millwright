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
    const expected = URL.parse(input, base)?.href ?? input;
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

async function assertURL(view: View, input: Expected, options: Options, negated: boolean) {
  const test = matches(input, view.base, options.ignoreCase);
  const { signal, timeout } = options;
  if (typeof input === 'string' || input instanceof RegExp) {
    return view.page.waitForURL(url => test(new URL(view.visible(url.href))) !== negated, {
      signal, waitUntil: 'commit', timeout: timeout ?? 5000,
    });
  }
  const assertion = expect(view.page);
  return (negated ? assertion.not : assertion).toHaveURL(url => {
    const visible = view.visible(url.href);
    return test(new URL(options.ignoreCase ? visible.toLocaleLowerCase() : visible));
  }, { signal, timeout });
}

export function packedURL(subject: unknown, negated: boolean, label?: string, timeout?: number) {
  const view = subject instanceof Object && views.get(subject);
  if (!view) return;
  return async (input: Expected, options: Options = {}) => {
    try {
      await assertURL(view, input, { ...options, timeout: options.timeout ?? timeout }, negated);
    } catch (error) {
      if (error instanceof Error) {
        const expected = typeof input === 'function' ? 'predicate' : String(input);
        const title = label ? label + '\n' : '';
        error.message = `${title}expect(page).toHaveURL failed\nExpected URL: ${negated ? 'not ' : ''}${expected}\nReceived URL: ${view.visible(view.page.url())}\n${error.message}`;
      }
      throw error;
    }
  };
}
