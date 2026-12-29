import { expect as base } from '@playwright/test';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import type { Page, Locator } from 'playwright-core';
import { info, inside } from './dsl.ts';

function snapshot(value: string | Buffer, name: string) {
  const path = inside(`${info().file}-snapshots`, name);
  if (process.argv.includes('--update-snapshots')) {
    writeFileSync(path, value);
  }
  const pass = existsSync(path) && readFileSync(path).equals(Buffer.from(value));
  if (!pass) {
    writeFileSync(info().outputPath('actual', name), value);
  }
  return { pass, message: () => `Snapshot ${path} ${pass ? 'matched' : 'did not match'}` };
}
const real = base.extend({
  toMatchSnapshot(value: string | Buffer, name: string) {
    return snapshot(value, name);
  },
  async toHaveScreenshot(target: Page | Locator, name: string) {
    return snapshot(await target.screenshot(), name);
  },
  async toMatchAriaSnapshot(locator: Locator, expected: string) {
    const actual = await locator.ariaSnapshot();
    const lines = expected
      .trimEnd()
      .split('\n')
      .filter((line) => line.trim());
    const indent = Math.min(...lines.map((line) => line.search(/\S/)));
    const pass = actual.trim() === lines.map((line) => line.slice(indent)).join('\n');
    return { pass, message: () => `Expected ARIA: ${expected}\nReceived: ${actual}` };
  },
});
function soft(target: object): object {
  const record = (error: unknown) => info().record(error);
  return new Proxy(target, {
    get(receiver, key) {
      const value: unknown = Reflect.get(receiver, key);
      if (typeof value === 'object' && value) {
        return soft(value);
      }
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        try {
          const result: unknown = Reflect.apply(value, receiver, args);
          return result instanceof Promise ? result.catch(record) : result;
        } catch (error) {
          record(error);
        }
      };
    },
  });
}
export const expect = new Proxy(real, {
  get(target, key) {
    if (key === 'soft') {
      return (value: unknown, message?: string) => soft(real(value, message));
    }
    return Reflect.get(target, key);
  },
});
