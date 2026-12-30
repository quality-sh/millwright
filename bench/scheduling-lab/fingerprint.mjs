// Static call sites only. Never import test code or evaluate a project's config.
import {createRequire} from 'node:module';
import {resolve, relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readdirSync} from 'node:fs';
const ts = createRequire(import.meta.url)('typescript');

const kinds = {
  navigation: 'goto reload goBack goForward setContent',
  ui: 'click dblclick fill selectOption check uncheck setChecked type hover press focus tap dragTo dispatchEvent move down up wheel',
  visual: 'screenshot toHaveScreenshot pdf',
  script: 'evaluate evaluateAll evaluateHandle addInitScript waitForFunction',
  wait: 'waitFor waitForURL waitForLoadState waitForTimeout waitForEvent waitForRequest waitForResponse',
  locator: 'locator getByTestId getByRole getByText getByLabel getByPlaceholder getByGrafanaSelector',
};
const category = new Map(Object.entries(kinds).flatMap(([k,v])=>v.split(' ').map(name=>[name,k])));
const requestMethods = new Set('get post put delete fetch head patch'.split(' '));
const callback = n => !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

function walk(n, f) {
  if (f(n) !== false) ts.forEachChild(n, child => { walk(child, f); });
}

function implementation(checker, expr, seen = new Set()) {
  if (!expr || seen.has(expr)) return;
  seen.add(expr);
  if (callback(expr) || ts.isMethodDeclaration(expr) || ts.isFunctionDeclaration(expr)) return expr;
  if (ts.isArrayLiteralExpression(expr)) return implementation(checker, expr.elements[0], seen);
  let sym = checker.getSymbolAtLocation(expr);
  if (sym?.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const decl = sym?.valueDeclaration;
  if (!decl || decl.getSourceFile().isDeclarationFile) return;
  if (ts.isBinaryExpression(decl)) return implementation(checker, decl.right, seen);
  return implementation(checker, decl.initializer ?? decl, seen);
}

function fixtures(checker, file) {
  const map = new Map();
  walk(file, n => {
    if (!ts.isCallExpression(n) || n.expression.name?.text !== 'extend') return;
    for (const prop of n.arguments[0]?.properties ?? []) {
      const fn = implementation(checker, prop.initializer ?? prop);
      if (fn) map.set(prop.name.text, fn);
    }
  });
  return map;
}

function profile(checker, functions, available, expand) {
  const counts = Object.fromEntries([...Object.keys(kinds), 'api','assert','unknown','helpers','fixtures','loops']
    .map(k=>[k,0]));
  const seen = new Set();
  const aliases = new Set(['request']);
  function visit(fn, fixtureRoot) {
    if (!fn?.body || seen.has(fn)) return;
    if (seen.size >= 96) { counts.unknown++; return; }
    seen.add(fn);
    if (fixtureRoot) {
      for (const item of fn.parameters[0]?.name.elements ?? []) {
        const name = (item.propertyName ?? item.name)?.text;
        if (name === 'request') aliases.add(item.name.text);
        const fixture = available.get(name);
        if (expand && fixture && !seen.has(fixture)) {
          counts.fixtures++;
          visit(fixture, true);
        }
      }
    }
    walk(fn.body, n => {
      if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) ||
          (callback(n) && ts.isVariableDeclaration(n.parent))) return false;
      if (ts.isIterationStatement(n, false)) counts.loops++;
      if (!ts.isCallExpression(n)) return;
      const expr = n.expression;
      const name = expr.name?.text ?? expr.text;
      const target = expand && implementation(checker, expr);
      if (target?.body) {
        if (!seen.has(target)) counts.helpers++;
        visit(target, false);
        return;
      }
      const owner = expr.expression;
      const receiver = owner?.name?.text ?? owner?.text;
      if (category.has(name)) counts[category.get(name)]++;
      else if (requestMethods.has(name) && aliases.has(receiver)) counts.api++;
      else if (/^to[A-Z]/.test(name)) counts.assert++;
      else if (!['expect','use','step','all','then','catch'].includes(name)) counts.unknown++;
    });
  }
  for (const fn of functions) visit(fn, true);
  return counts;
}

export function scan(root, paths, plugin) {
  const files = paths.map(p=>resolve(root,p));
  const entry = plugin && resolve(plugin, 'index.js');
  const options = {
    noLib:true, types:[], allowJs:true, checkJs:true, noEmit:true, target:ts.ScriptTarget.ESNext,
    moduleResolution:ts.ModuleResolutionKind.Node10, maxNodeModuleJsDepth:16,
  };
  const host = ts.createCompilerHost(options);
  // Resolve executable JS instead of declaration stubs, only in the pinned package.
  host.fileExists = path => (!path.includes('/node_modules/') ||
    (entry && path.startsWith(resolve(plugin)+'/') && path.endsWith('.js'))) && ts.sys.fileExists(path);
  const program = ts.createProgram(entry ? [...files,entry] : files, options, host);
  const checker = program.getTypeChecker();
  const shared = entry ? fixtures(checker,program.getSourceFile(entry)) : new Map();
  const rows = [];
  for (const path of files) {
    const file = program.getSourceFile(path);
    if (!file) throw Error(`Missing source: ${path}`);
    const pluginImported = file.statements.some(n => n.moduleSpecifier?.text === '@grafana/plugin-e2e');
    const available = new Map([...(pluginImported ? shared : []), ...fixtures(checker,file)]);
    function scope(node, inherited) {
      const hooks = [...inherited], children = [];
      walk(node, n => {
        if (!ts.isCallExpression(n)) return;
        const call = n.expression.getText(file);
        const fn = n.arguments.at(-1);
        if (!callback(fn)) return;
        if (/^test\.(beforeEach|afterEach)$/.test(call)) hooks.push(fn);
        else if (/^test\.describe(\.\w+)?$/.test(call)) children.push({scope:fn.body});
        else if (/^test(\.(only|skip|fixme))?$/.test(call)) children.push({fn,title:n.arguments[0]});
        else return;
        return false;
      });
      for (const item of children) {
        if (item.scope) { scope(item.scope,hooks); continue; }
        const {fn,title} = item;
        rows.push({file:relative(root,path),line:file.getLineAndCharacterOfPosition(title.getStart()).line+1,
          title:ts.isStringLiteralLike(title) ? title.text : null,
          body:profile(checker,[fn],available,false),
          graph:profile(checker,[...hooks,fn],available,true)});
      }
    }
    scope(file,[]);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , root, plugin] = process.argv;
  const files = readdirSync(root,{recursive:true}).filter(p=>p.endsWith('.spec.ts')).sort();
  const start = performance.now();
  const rows = scan(root, files, plugin);
  console.error({files:files.length, cases:rows.length, ms:performance.now()-start});
  console.log(JSON.stringify(rows));
}
