import { flags } from './flags.ts';
import { Module, registerHooks, createRequire, findPackageJSON } from 'node:module';
import { compileFunction, constants } from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve, isAbsolute } from 'node:path';
import { statSync, readFileSync } from 'node:fs';
import { getTsconfig, createPathsMatcher, parseTsconfig } from 'get-tsconfig';
import { parse, tokenizer } from 'acorn';
import { transform as transpile } from 'sucrase';
import { collection, Suite, type Spec } from './dsl.ts';
import './entry.ts';
const entry = new URL('./entry.' + import.meta.url.split('.').at(-1), import.meta.url).href;
const core = new URL('./browser.' + import.meta.url.split('.').at(-1), import.meta.url).href;
import './browser.ts';
const matchers = new Map<string, ReturnType<typeof createPathsMatcher>>();
let tsconfig: string | undefined;
export function configurePaths(path?: string) {
  tsconfig = path ? resolve(path) : undefined;
  matchers.clear();
}
const imports = flags.some((arg) => arg.split('=')[0] === '--only-changed')
  ? new Map<string, Set<string>>()
  : undefined;
const files = new Map<string, boolean>();
function track(from: string, path: string) {
  if (imports) {
    const deps = imports.get(from) ?? new Set<string>();
    deps.add(path);
    imports.set(from, deps);
  }
}
export function affected(file: string, changed: Set<string>, seen = new Set<string>()): boolean {
  if (changed.has(file)) {
    return true;
  }
  if (seen.has(file)) {
    return false;
  }
  seen.add(file);
  return [...(imports?.get(file) ?? [])].some((item) => affected(item, changed, seen));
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
  return paths.find((path) => {
    if (!files.has(path)) {
      files.set(path, !!statSync(path, { throwIfNoEntry: false })?.isFile());
    }
    return files.get(path);
  });
}
function project(name: string, parent: string | undefined) {
  if (!parent?.startsWith('file:') || parent.includes('/node_modules/') || name.includes(':')) {
    return;
  }
  for (const base of candidates(name, dirname(fileURLToPath(parent)))) {
    const path = source(base);
    if (path) {
      track(fileURLToPath(parent), path);
      return path;
    }
  }
}
function syntax(text: string) {
  try {
    const raw = Array.from(tokenizer(text, { ecmaVersion: 'latest', sourceType: 'module' }));
    const tokens = raw.map((t) => (t.type.label === 'name' ? text.slice(t.start, t.end) : t.type.label));
    let depth = 0;
    const top = tokens.map(t => {
      if (['{', '(', '[', '${'].includes(t)) depth++;
      if (['}', ')', ']'].includes(t)) depth--;
      return depth === 0;
    });
    const declared = (name: string) => tokens.some((t, i) => t === name &&
      (top[i] && ['const', 'let', 'var', 'import', ','].includes(tokens[i - 1]) ||
        tokens[i - 1] === 'as' || ['import', 'const', 'let', 'var'].includes(tokens[i - 2]) && tokens[i - 1] === '{'));
    const require =
      tokens.some((t, i) => t === 'require' && tokens[i + 1] === '(' && tokens[i - 1] !== '.') &&
      !tokens.some((t, i) => t === 'require' && ['const', 'let', 'var', 'import', 'as'].includes(tokens[i - 1]));
    const esm = tokens.some((t, i) => t === 'export' || (t === 'import' && tokens[i + 1] !== '('));
    const index = tokens.findIndex((t, i) => top[i] && t === 'module' &&
      tokens[i - 1] !== '.' && tokens[i - 1] !== '=>' && tokens.slice(i + 1, i + 4).join('') === '.exports=');
    return {
      require,
      esm,
      dirname: tokens.includes('__dirname') && !declared('__dirname'),
      filename: tokens.includes('__filename') && !declared('__filename'),
      assignment: index < 0 ? undefined : [raw[index].start, raw[index + 3].end],
    };
  } catch {
    return;
  }
}
function preamble(parsed: ReturnType<typeof syntax>) {
  let prelude = parsed?.require
    ? `import {createRequire as mwCreateRequire} from 'node:module';const require=mwCreateRequire(import.meta.url);`
    : '';
  if (parsed?.assignment) {
    if (parsed.dirname) prelude += 'const __dirname=import.meta.dirname;';
    if (parsed.filename) prelude += 'const __filename=import.meta.filename;';
  }
  return prelude;
}
function modulePackage(file: string) {
  const pkg = findPackageJSON(pathToFileURL(file));
  return !!pkg && JSON.parse(readFileSync(pkg, 'utf8')).type === 'module';
}
function transform(file: string, text: string) {
  const parsed = syntax(text);
  if (!parsed?.esm && !file.endsWith('x')) {
    if (!parsed?.assignment || !file.endsWith('.ts') || !modulePackage(file)) return;
  }
  if (parsed?.assignment) {
    const [start, end] = parsed.assignment;
    text = text.slice(0, start) + 'export default ' + text.slice(end);
  }
  if (/\.tsx?$/.test(file)) {
    text = transpile(text, { transforms: ['typescript'], disableESTransforms: true, filePath: file }).code;
  }
  return {
    format: 'module',
    source: preamble(parsed) + text,
    shortCircuit: true,
  };
}
export function install() {
  return registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:')) {
        return next(url, context);
      }
      if (url.includes('/node_modules/')) {
        const loaded = next(url, context);
        return loaded.format === 'commonjs' && context.conditions.includes('import')
          ? { ...loaded, format: 'commonjs-sync' }
          : loaded;
      }
      const file = fileURLToPath(url);
      if (file.endsWith('.json') && context.importAttributes && !context.importAttributes.type) {
        return next(url, { ...context, importAttributes: { ...context.importAttributes, type: 'json' } });
      }
      if (file.endsWith('.css')) {
        return { format: 'module', source: 'export default {};', shortCircuit: true };
      }
      if (!/\.[jt]sx?$/.test(file)) {
        return next(url, context);
      }
      return transform(file, readFileSync(file, 'utf8')) ?? next(url, context);
    },
    resolve(name, context, next) {
      if (/[/\\]node_modules[/\\](?:@playwright[/\\]test[/\\]index|playwright[/\\]test)\.js$/.test(name)) {
        return { url: new URL('./entry.cjs', import.meta.url).href, shortCircuit: true };
      }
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
  const text = readFileSync(file, 'utf8');
  const parsed = syntax(text);
  if (parsed?.esm) {
    try {
      const tree = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
      if (tree.body.some((n) => n.type === 'ImportDeclaration' || n.type.startsWith('Export'))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (parsed?.require) {
    return true;
  }
  return !modulePackage(file);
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
        const path = source(resolve(dirname(file), name)) ?? local.resolve(name);
        track(file, path);
        if (path.includes('/node_modules/') || !commonJS(path)) {
          return local(path);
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
  await collection.run({ file, suites: [new Suite()], specs }, async () => {
    if (commonJS(file)) {
      modules.load(file);
    } else {
      await import(url.href);
    }
  });
  return specs;
}
