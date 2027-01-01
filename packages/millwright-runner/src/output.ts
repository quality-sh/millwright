import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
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

function cacheDirectory() {
  try {
    const home = userInfo().homedir;
    const parent = join(home, '.cache');
    accessSync(existsSync(parent) ? parent : home, constants.W_OK | constants.X_OK);
    return join(parent, 'millwright', 'outputs');
  } catch {
    return join(tmpdir(), `millwright-output-${process.getuid?.() ?? 'user'}`);
  }
}

const cache = cacheDirectory();
const reports = new Map<string, string>();

export async function writeReport(file: string, text: string, outputs: string[], configured = outputs) {
  const managed = local(outputs, file);
  if (managed) checkPath(file);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  if (managed || (local(configured, file) && realpathSync(file) === file)) reports.set(file, stamp(file));
}

function manifest(dir: string) {
  return join(cache, createHash('sha256').update(dir).digest('hex'));
}

function history(dir: string) {
  const stat = lstatSync(cache, { throwIfNoEntry: false });
  if (!stat) return new Set<string>();
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error(`Unsafe output cache: ${cache}`);
  const path = manifest(dir);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return new Set<string>();
  return new Set(readFileSync(path, 'utf8').split('\n'));
}

async function remember(dir: string, stamps: string[]) {
  if (!stamps.length) return;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const generated = history(dir);
  for (const value of stamps) generated.add(value);
  const stage = join(cache, randomUUID());
  await writeFile(stage, [...generated].join('\n'), { flag: 'wx', mode: 0o600 });
  await rename(stage, manifest(dir));
}

function reportStamps(output: string, external: boolean) {
  const stamps: string[] = [];
  for (const [file, value] of reports) {
    if (!file.startsWith(output + sep) || (!external && !sourceEntry(file))) continue;
    stamps.push(value);
    for (let dir = dirname(file); dir !== output; dir = dirname(dir)) stamps.push(stamp(dir));
  }
  return stamps;
}

async function recordAttempt(dir: string, external: boolean, stamps: string[]) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  checkPath(dir);
  stamps.push(stamp(dir));
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (external || sourceEntry(entry.name)) stamps.push(stamp(join(entry.parentPath, entry.name)));
  }
}

export async function recordArtifacts(root: string, attempts: Set<string>, selected: Set<string>) {
  const folders = workspace(root);
  const groups = Map.groupBy(attempts, dir => dirname(dir));
  for (const output of selected) if (!groups.has(output)) groups.set(output, []);
  for (const [output, dirs] of groups) {
    const external = !local(folders, output);
    const stamps = reportStamps(output, external);
    for (const dir of dirs) await recordAttempt(dir, external, stamps);
    if (external && (dirs.length || stamps.length) && lstatSync(output, { throwIfNoEntry: false })?.isDirectory())
      stamps.push(stamp(output));
    await remember(output, stamps);
  }
}

async function recognized(dir: string, generated: Set<string>, external: boolean) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const { name, parentPath } = entry;
    if (name === '.git' || name === 'node_modules') return false;
    if (!external && !sourceEntry(name)) continue;
    if (!generated.has(stamp(join(parentPath, name)))) return false;
  }
  return true;
}

export async function ownedAttempt(root: string, dir: string) {
  const output = dirname(dir);
  const generated = history(output);
  return generated.has(stamp(dir)) && recognized(dir, generated, !local(workspace(root), output));
}

function includeAncestors(roots: string[], generated: Set<string>) {
  for (const child of roots) {
    if (!generated.has(stamp(child))) continue;
    for (const parent of roots) {
      if (!child.startsWith(parent + sep)) continue;
      for (let dir = dirname(child); dir !== parent; dir = dirname(dir)) generated.add(stamp(dir));
    }
  }
}

export async function clearDirectories(root: string, selected: Set<string>, protectedPaths: string[]) {
  const folders = workspace(root);
  const protectedRoots = [...folders, ...protectedPaths, cache];
  const ready: string[] = [];
  const generated = new Set<string>();
  for (const dir of selected) {
    checkPath(dir);
    if (dir === dirname(dir) || protectedRoots.some(path => path === dir || path.startsWith(dir + sep)))
      throw Error(`The output directory cannot contain a project or test directory: ${dir}`);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (dir.split(sep).some(name => name === '.git' || name === 'node_modules')) continue;
    for (const stamp of history(dir)) generated.add(stamp);
    ready.push(dir);
  }
  includeAncestors(ready, generated);
  for (const dir of ready) {
    const external = !local(folders, dir);
    if (!await recognized(dir, generated, external))
      throw Error(`The output directory contains ${external ? 'unrecognized files' : 'project sources'}: ${dir}`);
  }
  for (const dir of ready) {
    checkPath(dir);
    await rm(dir, { recursive: true, force: true });
    await rm(manifest(dir), { force: true });
  }
}
