import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { checkPath } from './dsl.ts';

function sourceEntry(name: string) {
  return name === 'package.json' || /\.[cm]?[jt]sx?$/i.test(name);
}

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return createHash('sha256').update(`${path}:${stat.dev}:${stat.ino}:${stat.ctimeNs}`).digest('hex');
}

export function packageRoot(root: string) {
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return process.cwd();
  }
}

function workspace(root: string) {
  return [root, process.cwd(), packageRoot(root)];
}

function local(folders: string[], dir: string) {
  return folders.some(folder => dir.startsWith(folder + sep));
}

export async function generatedArtifacts(root: string, attempts: Iterable<string>) {
  const folders = workspace(root);
  const artifacts: string[] = [];
  for (const dir of attempts) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    checkPath(dir);
    const external = !local(folders, dirname(dir));
    if (external) artifacts.push(stamp(dir));
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (external || sourceEntry(entry.name)) artifacts.push(stamp(join(entry.parentPath, entry.name)));
    }
  }
  return artifacts.length ? artifacts : undefined;
}

function history(dir: string): string[] {
  const path = join(dir, '.last-run.json');
  checkPath(path);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 16 * 1024 * 1024) return [];
  try {
    const run = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(run?.failedTests) || !['passed', 'failed', 'interrupted', 'timedout'].includes(run.status)) return [];
    const entries = Array.isArray(run.millwrightArtifacts) ? run.millwrightArtifacts : [];
    return [stamp(path), ...entries];
  } catch {
    return [];
  }
}

async function validateDirectory(dir: string, generated: Set<string>, external: boolean) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const { name, parentPath } = entry;
    if (name === '.git' || name === 'node_modules')
      throw Error(`The output directory contains project sources: ${dir}`);
    if (!external && !sourceEntry(name)) continue;
    if (!generated.has(stamp(join(parentPath, name))))
      throw Error(`The output directory contains ${external ? 'unrecognized files' : 'project sources'}: ${dir}`);
  }
}

export async function clearDirectories(root: string, selected: Set<string>, protectedPaths: string[]) {
  const folders = workspace(root);
  const protectedRoots = [...folders, ...protectedPaths];
  const ready: string[] = [];
  const generated = new Set([...selected].flatMap(history));
  for (const dir of selected) {
    if (dir === dirname(dir) || protectedRoots.some(path => path === dir || path.startsWith(dir + sep)))
      throw Error(`The output directory cannot contain a project or test directory: ${dir}`);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (dir.split(sep).some(name => name === '.git' || name === 'node_modules')) continue;
    await validateDirectory(dir, generated, !local(folders, dir));
    ready.push(dir);
  }
  for (const dir of ready) {
    checkPath(dir);
    await rm(dir, { recursive: true, force: true });
  }
}
