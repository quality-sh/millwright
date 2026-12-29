import { registerHooks, createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { getTsconfig, createPathsMatcher } from 'get-tsconfig';
import { collection, Suite, type Spec } from './dsl.ts';
import './entry.ts';
const entry = new URL('./entry.ts', import.meta.url).href;
const core = new URL('./browser.ts', import.meta.url).href;
import './browser.ts';
const require = createRequire(import.meta.url);
const matchers = new Map<string, ReturnType<typeof createPathsMatcher>>();
function candidates(name: string, dir: string) {
  if (name.startsWith('.')) {
    return [resolve(dir, name)];
  }
  if (!matchers.has(dir)) {
    const ts = getTsconfig(dir);
    matchers.set(dir, ts ? createPathsMatcher(ts) : null);
  }
  return matchers.get(dir)?.(name) ?? [];
}
function project(name: string, parent: string | undefined) {
  if (!parent?.startsWith('file:') || parent.includes('/node_modules/') || name.includes(':')) {
    return;
  }
  for (const base of candidates(name, dirname(fileURLToPath(parent)))) {
    for (const suffix of ['', '.ts', '.mts', '.js', '.mjs', '.cjs', '/index.ts', '/index.js']) {
      if (statSync(base + suffix, { throwIfNoEntry: false })?.isFile()) {
        return pathToFileURL(base + suffix).href;
      }
    }
  }
}
export function install() {
  return registerHooks({
    resolve(name, context, next) {
      if (name === '@playwright/test' || name === 'playwright/test') {
        return { url: entry, shortCircuit: true };
      }
      if (name === 'playwright' || name === 'playwright-core') {
        return { url: core, shortCircuit: true };
      }
      const path = project(name, context.parentURL);
      const result = next(path ?? name, context);
      const slot = context.parentURL?.startsWith('file:')
        ? new URL(context.parentURL).searchParams.get('mw_slot')
        : null;
      if (slot && result.url.startsWith('file:') && !result.url.includes('/node_modules/')) {
        const url = new URL(result.url);
        url.searchParams.set('mw_slot', slot);
        return { ...result, url: url.href };
      }
      return result;
    },
  });
}
export async function collect(file: string, worker: number) {
  const specs: Spec[] = [];
  const url = pathToFileURL(file);
  url.searchParams.set('mw_slot', String(worker));
  await collection.run({ suites: [new Suite()], specs }, async () => {
    if (file.endsWith('.cjs')) {
      delete require.cache[file];
      require(file);
    } else {
      await import(url.href);
    }
  });
  return specs;
}
