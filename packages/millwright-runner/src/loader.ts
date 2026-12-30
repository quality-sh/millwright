import { Module, registerHooks, createRequire, findPackageJSON } from 'node:module';
import { compileFunction, constants } from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve, isAbsolute } from 'node:path';
import { statSync, readFileSync } from 'node:fs';
import { getTsconfig, createPathsMatcher, parseTsconfig } from 'get-tsconfig';
import { parse } from 'acorn';
import { collection, Suite, type Spec } from './dsl.ts';
import './entry.ts';
const entry = new URL('./entry.ts', import.meta.url).href;
const core = new URL('./browser.ts', import.meta.url).href;
import './browser.ts';
const matchers = new Map<string, ReturnType<typeof createPathsMatcher>>();
let tsconfig: string | undefined;
export function configurePaths(path?: string) {
  tsconfig = path ? resolve(path) : undefined;
  matchers.clear();
}
const imports = new Map<string, Set<string>>();
export function affected(file: string, changed: Set<string>, seen = new Set<string>()): boolean {
  if (changed.has(file)) {
    return true;
  }
  if (seen.has(file)) {
    return false;
  }
  seen.add(file);
  return [...(imports.get(file) ?? [])].some((item) => affected(item, changed, seen));
}
function candidates(name: string, dir: string) {
  if (name.startsWith('.') || isAbsolute(name)) {
    return [resolve(dir, name)];
  }
  if (!matchers.has(dir)) {
    const ts = tsconfig ? { path: tsconfig, config: parseTsconfig(tsconfig) } : getTsconfig(dir);
    matchers.set(dir, ts ? createPathsMatcher(ts) : null);
  }
  return matchers.get(dir)?.(name) ?? [];
}
export function source(base: string) {
  const extensions = ['.js', '.jsx', '.ts', '.tsx', '.mts', '.mjs', '.cts', '.cjs'];
  const paths = ['', ...extensions, ...extensions.map((ext) => '/index' + ext)].map((s) => base + s);
  if (base.endsWith('.js')) {
    paths.splice(1, 0, base.slice(0, -3) + '.ts', base.slice(0, -3) + '.tsx');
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
      const from = fileURLToPath(parent);
      const deps = imports.get(from) ?? new Set<string>();
      deps.add(path);
      imports.set(from, deps);
      return path;
    }
  }
}
function transpile(file: string, text: string) {
  const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript');
  const cjs = /\bmodule\.exports\b|\bexport\s*=/.test(text);
  const { outputText } = ts.transpileModule(text, {
    fileName: file,
    compilerOptions: {
      module: cjs ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'mwElement',
      jsxFragmentFactory: 'mwFragment',
      esModuleInterop: true,
      inlineSourceMap: true,
      inlineSources: true,
    },
  });
  const jsx = /\.[jt]sx$/.test(file)
    ? `const mwFragment=Symbol.for('fragment');function mwElement(type,props,...children){return {type,props:{...props,children}}}`
    : '';
  return { format: cjs ? 'commonjs' : 'module', source: jsx + outputText, shortCircuit: true };
}
function transform(file: string, text: string) {
  if (/\.[jt]sx$/.test(file) || /\bexport\s*=/.test(text)) {
    return transpile(file, text);
  }
  if (!moduleSyntax(text)) {
    return;
  }
  if (/\bmodule\.exports\b/.test(text)) {
    return transpile(file, text);
  }
  const format = file.endsWith('.ts') ? 'module-typescript' : 'module';
  const prelude =
    /\brequire\s*\(/.test(text) && !/\b(?:const|let|var|import)\s+require\b/.test(text)
      ? `import {createRequire as mwCreateRequire} from 'node:module';const require=mwCreateRequire(import.meta.url);`
      : '';
  return { format, source: prelude + text, shortCircuit: true };
}
export function install() {
  return registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || url.includes('/node_modules/')) {
        return next(url, context);
      }
      const file = fileURLToPath(url);
      if (file.endsWith('.css')) {
        return { format: 'module', source: 'export default {};', shortCircuit: true };
      }
      if (!/\.[jt]sx?$/.test(file)) {
        return next(url, context);
      }
      return transform(file, readFileSync(file, 'utf8')) ?? next(url, context);
    },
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
function moduleSyntax(text: string) {
  return /(?:^|[;\n])\s*(?:import\s*['"{*\w]|export\s+)/m.test(text);
}
function commonJS(file: string) {
  if (!file.endsWith('.js')) {
    return file.endsWith('.cjs');
  }
  const pkg = findPackageJSON(pathToFileURL(file));
  const text = readFileSync(file, 'utf8');
  if (moduleSyntax(text)) {
    const program = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    if (program.body.some((n) => n.type === 'ImportDeclaration' || n.type.startsWith('Export'))) {
      return false;
    }
  }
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
