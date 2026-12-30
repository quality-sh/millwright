import { Module, registerHooks, createRequire, findPackageJSON } from 'node:module';
import { compileFunction, constants } from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { statSync, readFileSync } from 'node:fs';
import { getTsconfig, createPathsMatcher } from 'get-tsconfig';
import { collection, Suite, type Spec } from './dsl.ts';
import './entry.ts';
const entry = new URL('./entry.ts', import.meta.url).href;
const core = new URL('./browser.ts', import.meta.url).href;
import './browser.ts';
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
export function source(base: string) {
  const paths = ['', '.ts', '.mts', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'].map((s) => base + s);
  if (base.endsWith('.js')) {
    paths.splice(1, 0, base.slice(0, -3) + '.ts');
  }
  return paths.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}
function project(name: string, parent: string | undefined) {
  if (!parent?.startsWith('file:') || parent.includes('/node_modules/') || name.includes(':')) {
    return;
  }
  for (const base of candidates(name, dirname(fileURLToPath(parent)))) {
    const path = source(base);
    if (path) {
      return path;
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
function commonJS(file: string) {
  if (!file.endsWith('.js')) {
    return file.endsWith('.cjs');
  }
  const pkg = findPackageJSON(pathToFileURL(file));
  return !pkg || JSON.parse(readFileSync(pkg, 'utf8')).type !== 'module';
}
export class CommonJS {
  modules = new Map<string, Module>();
  load(file: string, parent?: Module): unknown {
    const cached = this.modules.get(file);
    if (cached) {
      return cached.exports;
    }
    const mod = new Module(file, parent);
    mod.filename = file;
    const local = createRequire(file);
    const require = new Proxy(local, {
      apply: (_, __, [name]: [string]) => {
        if (!name.startsWith('.')) {
          return local(name);
        }
        const path = local.resolve(name);
        if (path.includes('/node_modules/') || !commonJS(path)) {
          return local(name);
        }
        return this.load(path, mod);
      },
    });
    this.modules.set(file, mod);
    try {
      const body = compileFunction(
        readFileSync(file, 'utf8'),
        ['exports', 'require', 'module', '__filename', '__dirname'],
        {
          filename: file,
          importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        },
      );
      body.call(mod.exports, mod.exports, require, mod, file, dirname(file));
      mod.loaded = true;
      return mod.exports;
    } catch (error) {
      this.modules.delete(file);
      throw error;
    }
  }
}
export const discoveryModules = new CommonJS();
export async function collect(file: string, worker: number, modules = discoveryModules) {
  const specs: Spec[] = [];
  const url = pathToFileURL(file);
  url.searchParams.set('mw_slot', String(worker));
  await collection.run({ suites: [new Suite()], specs }, async () => {
    if (commonJS(file)) {
      modules.load(file);
    } else {
      await import(url.href);
    }
  });
  return specs;
}
