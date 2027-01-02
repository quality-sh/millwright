import { AsyncLocalStorage } from 'node:async_hooks';
import { Module, registerHooks, createRequire, findPackageJSON, type ResolveHookSync } from 'node:module';
import { compileFunction, constants } from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve, isAbsolute, extname, relative, sep } from 'node:path';
import { lstatSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { mappedPaths, validateSourceConfig } from './source-paths.ts';
import { parse, tokenizer } from 'acorn';
import { transform as transpile } from 'sucrase';
import { collection, Suite, type Spec } from './dsl.ts';
import { installSourceLocations } from './results.ts';
import './entry.ts';
const entry = new URL('./entry.' + import.meta.url.split('.').at(-1), import.meta.url).href;
const core = new URL('./browser.' + import.meta.url.split('.').at(-1), import.meta.url).href;
const playwrightTest = import.meta.resolve('@playwright/test');
function playwrightJSXRuntime() {
  try {
    return createRequire(playwrightTest).resolve('playwright/jsx-runtime');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return;
    throw error;
  }
}
const jsxRuntime = playwrightJSXRuntime();
import './browser.ts';
const imports = new Map<string, Map<string, string>>();
const files = new Map<string, boolean>();
function track(from: string, path: string, name: string) {
  const deps = imports.get(from) ?? new Map<string, string>();
  deps.set(path, name);
  imports.set(from, deps);
}
function dependenciesOf(file: string) {
  return imports.get(file)?.keys() ?? [];
}
export function entryImportErrors(root: string, entries: ReadonlyMap<string, Spec[]>) {
  const errors: Error[] = [];
  for (const file of entries.keys()) {
    const dependencies = new Set(dependenciesOf(file));
    for (const dependency of dependencies) {
      if (dependency === file) continue;
      for (const child of dependenciesOf(dependency)) dependencies.add(child);
      if (!entries.has(dependency)) continue;
      const from = relative(root, file), to = relative(root, dependency);
      const error = Error(`Error: test file "${from}" should not import test file "${to}"`);
      error.stack = `${error.message}\n    at ${pathToFileURL(file).href}:1:1`;
      errors.push(error);
    }
  }
  return errors;
}
export function affected(file: string, changed: Set<string>, seen = new Set<string>()): boolean {
  if (changed.has(file)) {
    return true;
  }
  if (seen.has(file)) {
    return false;
  }
  seen.add(file);
  return [...dependenciesOf(file)].some((item) => affected(item, changed, seen));
}
function relativeSpecifier(name: string) {
  return /^\.\.?(?:[/\\]|$)/.test(name);
}
const extensions = ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts'];
const substitutes = new Map([
  ['.js', ['.jsx', '.ts', '.tsx']], ['.jsx', ['.tsx']], ['.cjs', ['.cts']], ['.mjs', ['.mts']],
]);
function isFile(path: string) {
  if (!files.has(path)) files.set(path, !!statSync(path, { throwIfNoEntry: false })?.isFile());
  return files.get(path);
}
function sourceFile(base: string) {
  if (isFile(base)) return base;
  const suffix = extname(base);
  const replacements = substitutes.get(suffix);
  const stem = replacements ? base.slice(0, -suffix.length) : base;
  return (replacements ?? extensions).map(ext => stem + ext).find(isFile);
}
function mappedMain(base: string) {
  const manifest = resolve(base, 'package.json');
  if (!isFile(manifest)) return;
  try {
    const { main } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof main === 'string' && main) return sourceFile(resolve(base, main));
  } catch {
    return;
  }
}
export function source(base: string, mapped = false) {
  const file = sourceFile(base);
  if (file) return file;
  if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) return;
  if (!mapped && isFile(resolve(base,'package.json'))) return;
  return (mapped ? mappedMain(base) : undefined) ?? sourceFile(resolve(base, 'index'));
}
function project(name: string, parent: string | undefined, require: boolean) {
  if (!parent?.startsWith('file:') || parent.includes('/node_modules/') || name.includes(':')) {
    return;
  }
  const file = fileURLToPath(parent);
  const mapped = !relativeSpecifier(name) && !isAbsolute(name);
  for (const base of mapped ? mappedPaths(file, name) : [resolve(dirname(file), name)]) {
    const path = source(base, mapped) ?? (require && !mapped ? typedDirectory(base) : undefined);
    if (path) return path;
  }
}
function canDeclare(text: string, binding: '__dirname' | '__filename' | 'require') {
  try {
    parse(`${text}\n;const ${binding}=0;`, { ecmaVersion: 'latest', sourceType: 'module' });
    return true;
  } catch {
    return false;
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
    const free = tokens.includes('require') && canDeclare(text, 'require');
    const require = free && tokens.some((t, i) => t === 'require' && tokens[i + 1] === '(' && tokens[i - 1] !== '.');
    const resolves = free && tokens.some((t, i) => t === 'require' && tokens[i - 1] !== '.' &&
      tokens[i + 1] === '.' && tokens[i + 2] === 'resolve');
    const esm = tokens.some((t, i) => t === 'export' || (t === 'import' && tokens[i + 1] !== '('));
    const index = tokens.findIndex((t, i) => top[i] && t === 'module' &&
      tokens[i - 1] !== '.' && tokens[i - 1] !== '=>' && tokens.slice(i + 1, i + 4).join('') === '.exports=');
    return {
      require,
      resolves,
      esm,
      dirname: tokens.includes('__dirname') && canDeclare(text, '__dirname'),
      filename: tokens.includes('__filename') && canDeclare(text, '__filename'),
      assignment: index < 0 ? undefined : [raw[index].start, raw[index + 3].end],
    };
  } catch {
    return;
  }
}
const activeModules = new AsyncLocalStorage<CommonJS>();
export function projectRequire(url: string) {
  const local = createRequire(url);
  const file = fileURLToPath(url);
  const native = local.resolve;
  const wrapped = new Proxy(local, {
    apply: (_, __, [name]: [string]) => {
      const modules = activeModules.getStore();
      if (modules && relativeSpecifier(name)) {
        const path = source(resolve(dirname(file), name)) ?? native(name);
        track(file, path, name);
        if (!path.includes('/node_modules/') && commonJS(path, true)) {
          return modules.load(path);
        }
      }
      return local(name);
    },
  });
  wrapped.resolve = Object.assign((name: string, options?: { paths?: string[] }) => {
    const path = options ? undefined : project(name, url, true);
    return native(path ?? name, options);
  }, { paths: native.paths });
  return wrapped;
}
function preamble(file: string, parsed: ReturnType<typeof syntax>) {
  if (!parsed || (!parsed.assignment && !commonPathBindings(file))) return '';
  let prelude = '';
  if (parsed.resolves || parsed.require) {
    prelude = `import {projectRequire as mwCreateRequire} from ${JSON.stringify(import.meta.url)};const require=mwCreateRequire(import.meta.url);`;
  }
  if (parsed.dirname) prelude += 'const __dirname=import.meta.dirname;';
  if (parsed.filename) prelude += 'const __filename=import.meta.filename;';
  return prelude;
}
function commonPathBindings(file: string) {
  if (/\.m[jt]s$/.test(file)) return false;
  return /\.c[jt]s$/.test(file) || !modulePackage(file);
}
function modulePackage(file: string) {
  const pkg = findPackageJSON(pathToFileURL(file));
  return !!pkg && JSON.parse(readFileSync(pkg, 'utf8')).type === 'module';
}
const compiled = new Map<string, ReturnType<typeof transform>>();
const loadedSources = new Set<string>();
const nativeSources = new Set<string>();
export async function loadConfig(file: string) {
  const namespace = await import(pathToFileURL(file).href);
  const path = realpathSync(file);
  nativeSources.add(path);
  const format = compiled.get(path)?.format;
  const common = format ? format === 'commonjs' : commonPathBindings(path);
  const config = common ? namespace.default : namespace;
  if (config && typeof config === 'object' && 'default' in config) return config.default;
  return !common && commonPathBindings(path) ? { ...config } : config;
}
function typeOnly(ts: typeof import('typescript'), node: import('typescript').ImportDeclaration | import('typescript').ExportDeclaration) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (!clause || clause.isTypeOnly) return !!clause;
  if (ts.isImportClause(clause) && clause.name) return false;
  const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause.exportClause;
  return !!bindings && 'elements' in bindings && bindings.elements.length > 0 && bindings.elements.every(item => item.isTypeOnly);
}
function importLocation(file: string, name: string, text = readFileSync(file, 'utf8')) {
  const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    if (typeOnly(ts, node)) continue;
    if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== name) continue;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return `${pathToFileURL(file).href}:${line + 1}:${character + 1}`;
  }
}
function importFrames(file: string) {
  const entry = collection.getStore()?.file;
  if (!entry || entry === file) return [];
  const parents = new Map<string, string>();
  const pending = new Set([entry]);
  for (const parent of pending) {
    if (parent === file) break;
    for (const child of dependenciesOf(parent)) {
      if (pending.has(child)) continue;
      pending.add(child);
      parents.set(child, parent);
    }
  }
  const frames: string[] = [];
  for (let parent = parents.get(file); parent; parent = parents.get(file)) {
    const location = importLocation(parent, imports.get(parent)!.get(file)!);
    if (!location) break;
    frames.push(location);
    file = parent;
  }
  return frames;
}
function parseFailure(error: SyntaxError, file: string, line: number, column: number) {
  const message = error.message.replace(/^Error transforming .*?: /, '').replace(/ \(\d+:\d+\)$/, '');
  error.message = `${file}: ${message} (${line}:${column})`;
  const frames = [`${pathToFileURL(file).href}:${line}:${column}`, ...importFrames(file)];
  error.stack = [String(error), ...frames].join('\n    at ');
  return error;
}
function syntaxLocation(error: unknown) {
  if (!(error instanceof SyntaxError) || !('loc' in error)) return;
  const loc = error.loc;
  if (loc && typeof loc === 'object' && 'line' in loc && 'column' in loc &&
      typeof loc.line === 'number' && typeof loc.column === 'number')
    return { line: loc.line, column: loc.column };
}
function commonJSX(file: string, text: string) {
  if (!commonPathBindings(file)) return false;
  const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript');
  return !ts.isExternalModule(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
}
// @provenance rule: rule_mw_error_locations
function compileSource(file: string, text: string, transforms: ('typescript' | 'jsx' | 'imports')[]) {
  try {
    return transpile(text, {
      transforms, disableESTransforms: true, filePath: file, preserveDynamicImport: true,
      jsxRuntime: 'automatic', jsxImportSource: jsxRuntime ? 'millwright:playwright' : 'react', production: true,
    }).code;
  } catch (error) {
    const loc = syntaxLocation(error);
    if (loc && error instanceof SyntaxError) throw parseFailure(error, file, loc.line, Math.max(0, loc.column - 1));
    throw error;
  }
}
function stripStylesheets(file: string, text: string) {
  if (!text.includes('.css') || !commonPathBindings(file)) return text;
  let tree;
  try {
    tree = parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true });
  } catch (error) {
    const loc = syntaxLocation(error);
    if (loc && error instanceof SyntaxError) throw parseFailure(error, file, loc.line, loc.column);
    throw error;
  }
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration' || !String(node.source.value).endsWith('.css')) continue;
    const blank = text.slice(node.start, node.end).replace(/[^\r\n]/g, ' ');
    text = text.slice(0, node.start) + blank + text.slice(node.end);
  }
  return text;
}
function parseSource(file: string) {
  let text = readFileSync(file, 'utf8');
  loadedSources.add(file);
  const transforms: ('typescript' | 'jsx' | 'imports')[] = [];
  if (/\.[cm]?tsx?$/.test(file)) transforms.push('typescript');
  if (/\.[jt]sx$/.test(file)) {
    transforms.push('jsx');
    if (commonJSX(file, text)) transforms.push('imports');
  }
  if (transforms.length) text = compileSource(file, text, transforms);
  const decorated = transforms.length > 0 && /(?:^|[;{}(,]|\bexport(?:\s+default)?)\s*@/m.test(text);
  if (decorated) {
    const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript');
    text = ts.transpileModule(text, { compilerOptions: {
      experimentalDecorators: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    } }).outputText;
  }
  const parsed = syntax(text);
  return { text: parsed?.esm ? stripStylesheets(file, text) : text, parsed, decorated, common: transforms.includes('imports') };
}
function needsCommonJS(file: string, parsed: ReturnType<typeof syntax>) {
  return !!(parsed?.require || parsed?.resolves) && !commonPathBindings(file);
}
function bindingSource(path: string, seen: Set<string>) {
  if (path.endsWith('.json')) return true;
  if (seen.has(path) || path.split(sep).includes('node_modules') || !/\.[cm]?[jt]sx?$/.test(path)) return false;
  seen.add(path);
  const child = parseSource(path);
  if (needsCommonJS(path, child.parsed)) return true;
  return child.common || !!child.parsed?.assignment || (!!child.parsed?.esm && requiresBindings(path, child.text, seen));
}
function needsRequire(file: string, name: string, seen: Set<string>) {
  if (!jsxRuntime && name === 'react/jsx-runtime' && /\.[jt]sx$/.test(file)) return true;
  if (relativeSpecifier(name) || isAbsolute(name)) {
    const base = resolve(dirname(file), name);
    const target = source(base);
    return target ? bindingSource(target, seen) : !!isFile(resolve(base, 'package.json'));
  }
  if (name.includes(':') || name === '@playwright/test' || name === 'playwright/test') return false;
  for (const candidate of mappedPaths(file, name)) {
    const path = source(candidate, true);
    if (path) return bindingSource(path, seen);
  }
  return !!linkedSubpath(file, name);
}
function staticSource(node: import('acorn').Statement | import('acorn').ModuleDeclaration) {
  if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    return node.source;
}
function requiresBindings(file: string, text: string, seen = new Set([file])) {
  try {
    const tree = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    for (const node of tree.body) {
      const source = staticSource(node);
      if (source && needsRequire(file, String(source.value), seen)) return true;
    }
  } catch {
    return false;
  }
  return false;
}
function bindingNames(pattern: import('acorn').Pattern): string[] {
  switch (pattern.type) {
    case 'Identifier': return [pattern.name];
    case 'RestElement': return bindingNames(pattern.argument);
    case 'AssignmentPattern': return bindingNames(pattern.left);
    case 'ArrayPattern': return pattern.elements.flatMap(item => item ? bindingNames(item) : []);
    case 'ObjectPattern': return pattern.properties.flatMap(p => bindingNames(p.type === 'Property' ? p.value : p));
    case 'MemberExpression': return [];
  }
}
function exportName(exported: import('acorn').Identifier | import('acorn').Literal) {
  return exported.type === 'Identifier' ? exported.name : String(exported.value);
}
function explicitExports(node: import('acorn').Statement | import('acorn').ModuleDeclaration) {
  if (node.type === 'ExportAllDeclaration' && node.exported) return [exportName(node.exported)];
  if (node.type !== 'ExportNamedDeclaration') return [];
  const declaration = node.declaration;
  if (!declaration) return node.specifiers.map(({ exported }) => exportName(exported));
  if (declaration.type === 'VariableDeclaration') return declaration.declarations.flatMap(item => bindingNames(item.id));
  return [declaration.id.name];
}
function hoistImports(text: string) {
  const options = { ecmaVersion: 'latest', sourceType: 'module' } as const;
  const { body } = parse(text, options);
  let insert = body[0]?.start ?? 0;
  let executable = false;
  const imports: string[] = [];
  for (const node of body) {
    if (!staticSource(node)) {
      executable = true;
    } else if (!executable) {
      insert = node.end;
    } else {
      const declaration = text.slice(node.start, node.end);
      const tokens = Array.from(tokenizer(declaration, options), token => {
        if (token.type.label === 'string' && 'value' in token) return JSON.stringify(token.value).replaceAll("'", "\\'");
        return declaration.slice(token.start, token.end);
      });
      imports.push(tokens.join(' '));
      text = text.slice(0, node.start) + ';' + declaration.slice(1).replace(/[^\r\n]/g, ' ') + text.slice(node.end);
    }
  }
  if (imports.length) text = text.slice(0, insert) + ';' + imports.join(';') + ';' + text.slice(insert);
  if (!body.some(node => node.type === 'ExportAllDeclaration' && !node.exported)) return { text, prelude: '' };
  const reserved = body.flatMap(explicitExports).map(name => {
    const value = name === 'hasOwnProperty' ? 'Object.prototype.hasOwnProperty' : 'void 0';
    return `Object.defineProperty(exports,${JSON.stringify(name)},{value:${value},writable:true,enumerable:true,configurable:true});`;
  });
  return { text, prelude: reserved.join('') };
}
function compileBindings(file: string, { text, parsed }: ReturnType<typeof parseSource>) {
  const hoisted = hoistImports(text);
  let prelude = hoisted.prelude;
  if (parsed?.resolves) {
    const loader = JSON.stringify(fileURLToPath(import.meta.url));
    const url = JSON.stringify(pathToFileURL(file).href);
    prelude += `require.resolve=require(${loader}).projectRequire(${url}).resolve;`;
  }
  const compiled = compileSource(file, hoisted.text, ['imports']);
  return prelude ? prepend(compiled, `"use strict";${prelude}`) : compiled;
}
function scriptSource(file: string, { text, parsed, decorated }: ReturnType<typeof parseSource>) {
  if (!parsed?.esm && !/\.(?:[jt]sx|mts)$/.test(file)) {
    const assigned = parsed?.assignment && file.endsWith('.ts');
    if (file.endsWith('.cts') || (file.endsWith('.ts') && !modulePackage(file))) {
      return { format: 'commonjs', source: text, shortCircuit: true };
    }
    if (!decorated && !assigned) return;
  }
  return { format: 'module', source: render(file, text, parsed), shortCircuit: true };
}
function transform(file: string) {
  const source = parseSource(file);
  if (source.common || (source.parsed?.esm && commonPathBindings(file) && requiresBindings(file, source.text))) {
    nativeSources.add(file);
    const text = source.common ? source.text : compileBindings(file, source);
    return { format: 'commonjs', source: text, shortCircuit: true };
  }
  return scriptSource(file, source);
}
function render(file: string, text: string, parsed: ReturnType<typeof syntax>) {
  if (parsed?.assignment) {
    const [from, to] = parsed.assignment;
    text = text.slice(0, from) + 'export default ' + text.slice(to);
  }
  return prepend(text, preamble(file, parsed));
}
function prepend(text: string, prelude: string) {
  const start = text.startsWith('#!') ? text.indexOf('\n') + 1 : 0;
  return text.slice(0, start) + prelude + text.slice(start);
}
const legacy = Number(process.versions.node.split('.')[0]) < 24;
function localSource(file: string) {
  if (file.endsWith('.css')) return { format: 'module', source: 'export default {};', shortCircuit: true };
  if (!/\.[cm]?[jt]sx?$/.test(file)) return;
  if (!compiled.has(file)) compiled.set(file, transform(file));
  return compiled.get(file);
}
function attributes(url: string, input?: Record<string, string | undefined>) {
  return url.endsWith('.json') && !input?.type ? { importAttributes: { ...input, type: 'json' } } : {};
}
function catalogSource(file: string, required: boolean) {
  const local = localSource(file);
  if (required && !local && file.endsWith('.js') && modulePackage(file)) {
    nativeSources.add(file);
    return { format: 'commonjs', source: readFileSync(file, 'utf8'), shortCircuit: true };
  }
  if (required && local?.format === 'module' && requiredSource(file, local.source)) {
    nativeSources.add(file);
    return { ...local, format: 'commonjs', source: compileBindings(file, parseSource(file)) };
  }
  return local;
}
function linkedPackage(file: string, pkg: string) {
  for (const dir of createRequire(file).resolve.paths(pkg) ?? []) {
    const link = resolve(dir, pkg);
    const stat = lstatSync(link, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isSymbolicLink()) return;
    const root = realpathSync(link);
    if (root.split(sep).includes('node_modules')) return;
    const manifest = resolve(root, 'package.json');
    if (statSync(manifest, { throwIfNoEntry: false }) && JSON.parse(readFileSync(manifest, 'utf8')).exports != null) return;
    return root;
  }
}
function linkedSubpath(file: string, name: string) {
  const parts = name.split('/');
  const depth = name.startsWith('@') ? 2 : 1;
  if (parts.length <= depth || /[:#?\\]/.test(name) || parts.some(part => !part || part === '.' || part === '..')) return;
  const root = linkedPackage(file, parts.slice(0, depth).join('/'));
  if (!root) return;
  const base = resolve(root, ...parts.slice(depth));
  for (const ext of ['.js', '.json', '.node', '.ts']) {
    const path = base + ext;
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return realpathSync(path);
  }
}
const requireExtensions = ['.js', '.json', '.node', '.ts', '.cts', '.tsx', '.jsx'];
function requireFile(base: string) {
  return requireExtensions.map(suffix => base + suffix).find(isFile);
}
function typedDirectory(base: string) {
  const manifest = resolve(base, 'package.json');
  if (!isFile(manifest) || requireFile(base)) return;
  try {
    const { main } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof main === 'string' && main) {
      const entry = resolve(base, main);
      if (isFile(entry)) return;
      const target = requireFile(entry) ?? requireFile(resolve(entry, 'index'));
      if (target) return target;
    }
    return requireFile(resolve(base, 'index'));
  } catch {
    return;
  }
}
function resolveBareCjs(file: string, name: string) {
  if (relativeSpecifier(name) || isAbsolute(name) || name.includes(':')) return;
  try {
    const resolved = createRequire(file).resolve(name);
    if (resolved.endsWith('.js') || resolved.endsWith('.cjs')) return resolved;
  } catch {
    return;
  }
}
function missingImport(file: string, name: string, require: boolean) {
  if (!require) {
    const bare = resolveBareCjs(file, name);
    if (bare) return bare;
    const emitted = compiled.get(file)?.source;
    if (!relativeSpecifier(name) || !emitted || !commonPathBindings(file) || !importLocation(file, name, emitted)) return;
    const path = createRequire(file).resolve(name);
    track(file, path, name);
    return path;
  }
  let linked;
  try {
    linked = linkedSubpath(file, name);
  } catch {
    return;
  }
  if (linked) track(file, linked, name);
  return linked;
}
function missingModule(error: unknown) {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_UNSUPPORTED_DIR_IMPORT');
}
function projectImport(name: string, parent: string | undefined, require: boolean) {
  const path = project(name, parent, require);
  if (path && parent) track(fileURLToPath(parent), path, name);
  return path;
}
const resolveProject: ResolveHookSync = (name, context, next) => {
  if (jsxRuntime && name === 'millwright:playwright/jsx-runtime') {
    return new Set(context.conditions).has('import')
      ? next('playwright/jsx-runtime', { ...context, parentURL: playwrightTest })
      : next(jsxRuntime, context);
  }
  const parent = context.parentURL;
  const require = !new Set(context.conditions).has('import');
  const path = projectImport(name, parent, require);
  try {
    return next(path ?? name, context);
  } catch (error) {
    if (path || !parent?.startsWith('file:') || parent.includes('/node_modules/') || !missingModule(error)) throw error;
    const linked = missingImport(fileURLToPath(parent), name, require);
    if (linked) return next(linked, context);
    throw error;
  }
};
function scopedURL(url: string, parent?: string) {
  if (url === import.meta.url) return url;
  if (!parent?.startsWith('file:') || !url.startsWith('file:') || url.includes('/node_modules/')) return url;
  const slot = new URL(parent).searchParams.get('mw_slot');
  if (!slot) return url;
  const scoped = new URL(url);
  scoped.searchParams.set('mw_slot', slot);
  return scoped.href;
}
function requiredSource(file: string, text: string) {
  return needsCommonJS(file, syntax(text)) || requiresBindings(file, text);
}
export function install() {
  installSourceLocations(loadedSources);
  return registerHooks({
    load(url, context, next) {
      if (url === import.meta.url) return next(url, context);
      if (url.startsWith('file:') && !url.includes('/node_modules/')) {
        const local = catalogSource(fileURLToPath(url), !new Set(context.conditions).has('import'));
        if (local) return local;
      }
      const loaded = next(url, context);
      return legacy && loaded.format === 'commonjs' && loaded.source != null && context.conditions.includes('import')
        ? { ...loaded, format: 'commonjs-sync' }
        : loaded;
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
      const resolved = resolveProject(name, context, next);
      return {
        ...resolved,
        ...attributes(resolved.url, context.importAttributes),
        url: scopedURL(resolved.url, context.parentURL),
      };
    },
  });
}
function commonJS(file: string, required: boolean) {
  if (!file.endsWith('.js')) {
    return file.endsWith('.cjs');
  }
  if (!required && modulePackage(file)) return false;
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
  return true;
}
function compileCommonJS(file: string) {
  const text = readFileSync(file, 'utf8');
  try {
    return compileFunction(text, ['exports', 'require', 'module', '__filename', '__dirname'], {
      filename: file,
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      try {
        parse(text, { ecmaVersion: 'latest', allowReturnOutsideFunction: true });
      } catch (cause) {
        const loc = syntaxLocation(cause);
        if (loc) throw parseFailure(error, file, loc.line, loc.column);
      }
    }
    throw error;
  }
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
        if (!relativeSpecifier(name)) {
          return local(name);
        }
        const path = source(resolve(dirname(file), name)) ?? local.resolve(name);
        track(file, path, name);
        if (path.includes('/node_modules/') || !commonJS(path, true)) {
          return local(path);
        }
        return this.load(path, mod);
      },
    });
    this.modules.set(file, mod);
    try {
      loadedSources.add(file);
      const body = compileCommonJS(file);
      body.call(mod.exports, mod.exports, require, mod, file, dirname(file));
      mod.loaded = true;
      return mod.exports;
    } catch (error) {
      this.modules.delete(file);
      throw error;
    }
  }
}
export function needsNativeCache(file: string) {
  return nativeEntry(file) || (nativeSources.size > 0 && affected(file, nativeSources));
}
function nativeEntry(file: string) {
  return /\.(?:cts|tsx?|jsx)$/.test(file) && localSource(file)?.format === 'commonjs';
}
const discoveryModules = new CommonJS();
function importedCalls(file: string, text: string) {
  const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript');
  const options = { allowJs: true, noResolve: true, noLib: true, types: [] };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? source : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const ends = new Map<string, number>();
  function visit(node: import('typescript').Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const symbol = checker.getSymbolAtLocation(node.expression);
      if (symbol?.declarations?.some(d => ts.isImportSpecifier(d) || ts.isImportClause(d))) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.expression.getStart(source));
        ends.set(`${line + 1}:${character + 1}`, node.expression.getWidth(source));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return ends;
}
function declarationColumns(file: string, specs: Spec[]) {
  if (!specs.length || /\.m[jt]s$/.test(file) || modulePackage(file)) return;
  const local = localSource(file);
  if (local?.format !== 'module') return;
  const calls = importedCalls(file, local.source);
  for (const {location} of specs) {
    location.column += calls.get(`${location.line}:${location.column}`) ?? 0;
  }
}
export async function collect(file: string, worker: number, modules: CommonJS | null = discoveryModules) {
  validateSourceConfig(file);
  const specs: Spec[] = [];
  const asyncDescribes: Promise<unknown>[] = [];
  const url = pathToFileURL(file);
  if (modules && worker !== -1) url.searchParams.set('mw_slot', String(worker));
  const root = new Suite();
  root.location.file = file;
  const runCollect = async () => {
    if (nativeEntry(file)) {
      createRequire(file)(file);
    } else if (modules && commonJS(file, false)) {
      modules.load(file);
    } else {
      await import(url.href);
    }
  };
  await collection.run({ file, suites: [root], specs, asyncDescribes }, () =>
    modules ? activeModules.run(modules, runCollect) : runCollect(),
  );
  if (asyncDescribes.length) await Promise.all(asyncDescribes);
  if (worker === -1) {
    const sources = Map.groupBy(specs, spec => spec.location.file);
    for (const [source, declarations] of sources) {
      if (sources.size === 1 && extname(source) !== extname(file)) root.location.file = source;
      if (source === file || compiled.has(source)) declarationColumns(source, declarations);
    }
  }
  return specs;
}
