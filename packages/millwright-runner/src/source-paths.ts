import { readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { createPathsMatcher, parseTsconfig, type PathsMatcher } from 'get-tsconfig';
import JSON5 from 'json5';

type Mapping = { allowJs: boolean; match: PathsMatcher };
const directories = new Map<string, Mapping[]>();
const validated = new Set<string>();
let override: string | undefined;

export function configurePaths(path?: string) {
  override = path ? resolve(path) : undefined;
  directories.clear();
  validated.clear();
}

function nearestConfig(dir: string) {
  for (;;) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const path = resolve(dir, name);
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    }
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

function validate(path: string) {
  if (validated.has(path)) return;
  try {
    JSON5.parse(readFileSync(path, 'utf8'));
    validated.add(path);
  } catch (error) {
    throw Error(`Failed to load tsconfig file at ${path}:\n${error instanceof Error ? error.message : String(error)}`);
  }
}

export function validateSourceConfig(file: string) {
  const path = override ?? nearestConfig(dirname(file));
  if (path) validate(path);
}

function mappings(path: string, seen = new Set<string>()): Mapping[] {
  if (seen.has(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return [];
  seen.add(path);
  validate(path);
  const config = parseTsconfig(path);
  const match = createPathsMatcher({ path, config });
  const allowJs = config.compilerOptions?.allowJs ?? basename(path) === 'jsconfig.json';
  const result = match ? [{ allowJs, match }] : [];
  for (const ref of config.references ?? []) {
    const name = ref.path.endsWith('.json') ? ref.path : `${ref.path}.json`;
    result.push(...mappings(resolve(dirname(path), name), seen));
  }
  return result;
}

export function mappedPaths(file: string, name: string) {
  if (isBuiltin(name)) return [];
  const key = override ?? dirname(file);
  let paths = directories.get(key);
  if (!paths) {
    const config = override ?? nearestConfig(key);
    paths = config ? mappings(config) : [];
    directories.set(key, paths);
  }
  const typed = /\.tsx?$/.test(file);
  return paths.flatMap(({ allowJs, match }) => typed || allowJs ? match(name) : []);
}
