import { flags } from './flags.ts';
import type { Server } from './server.ts';
import { defaultTerminal, defaultMatch } from './defaults.ts';
import { existsSync, lstatSync, statSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdir } from 'node:fs/promises';
import { dirname, resolve, relative, basename, sep } from 'node:path';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { minimatch } from 'minimatch';
import { errorOf, validateTag, type Spec, type Suite, type Use, type Settings } from './dsl.ts';
import { clearDirectories, packageRoot } from './output.ts';
import { collect, source, affected, entryImportErrors, loadConfig, needsNativeCache } from './loader.ts';
import { configurePaths } from './source-paths.ts';
import { parameterErrors, workerProfiles } from './fixtures.ts';
import { environmentSources, prerequisites, stages, workerCapacity } from './projects.ts';
import type { ScreenshotConfigOptions, SnapshotComparatorOptions, UpdateSnapshots } from './snapshots.ts';
import type { AriaChildrenMode, AriaSnapshotConfig } from './aria.ts';
import type { UpdateSourceMethod } from './aria-patch.ts';
export type Case = ReturnType<typeof metadata> & {
  id: string;
  index: number;
  retries: number;
  rules?: Exclude<Settings['retries'], number>;
  timeout: number;
  slowed: boolean;
  skip: boolean;
  fail: boolean;
  parallel: boolean;
  serial: number;
};
export type Group = {
  workerKey: string;
  workerLimit?: number;
  isolated: boolean;
  hookBatch?: object;
  dispatch?: Case[];
  file: string;
  key: string;
  tests: Case[];
  project: string;
  repeat: number;
  phase: number;
  direct: boolean;
  envFrom: string[];
  cleanup: boolean;
  dependencies: string[];
};
export type Plan = {
  metadata: { actualWorkers: number };
  argv: string[];
  retryStrategy: 'immediate' | 'deferred' | 'isolated';
  rootDir: string;
  configDir: string;
  projects: ReturnType<typeof projectInfo>[];
  webServer?: Server | Server[];
  preserveOutput?: string;
  quiet: boolean;
  errors?: Error[];
  groups: Group[];
  workers: number;
  maxFailures: number;
  globalTimeout: number;
  failOnFlakyTests: boolean;
  reporter: [string, object?][];
  outputDir: string;
  list: boolean;
  updateSnapshots: UpdateSnapshots;
  updateSourceMethod: UpdateSourceMethod;
  reportSlowTests: { max: number; threshold: number } | null;
};
type Pattern = string | RegExp;
type Project = Partial<Settings> & {
  workers?: number | string;
  repeatEach?: number;
  dependency?: boolean;
  cleanup?: boolean;
  rootDir?: string;
  grep?: RegExp | RegExp[];
  grepInvert?: RegExp | RegExp[];
  ignoreSnapshots?: boolean;
  snapshotDir?: string;
  snapshotPathTemplate?: string;
  respectGitIgnore?: boolean;
  outputDir?: string;
  metadata?: object;
  name?: string;
  tag?: string | string[];
  testDir?: string;
  use?: Use;
  fullyParallel?: boolean;
  testMatch?: Pattern | Pattern[];
  testIgnore?: Pattern | Pattern[];
  dependencies?: string[];
  teardown?: string;
  expect?: {
    timeout?: number;
    toPass?: { timeout?: number; intervals?: number[] };
    toMatchSnapshot?: SnapshotComparatorOptions;
    toHaveScreenshot?: ScreenshotConfigOptions;
    toMatchAriaSnapshot?: AriaSnapshotConfig;
  };
};
type PluginInstance = {
  setup?: (config: unknown, configDir: string, rootSuite?: unknown, reporter?: unknown) => unknown;
  teardown?: () => unknown;
};
type PluginFactory = PluginInstance | (() => PluginInstance | Promise<PluginInstance>);
type Config = Project &
  Pick<Plan, 'webServer' | 'preserveOutput'> & {
    tsconfig?: string;
    quiet?: boolean;
    retryStrategy?: string;
    updateSnapshots?: string;
    updateSourceMethod?: string;
    shard?: { current: number; total: number };
    reporter?: string | Plan['reporter'];
    projects?: Project[];
    globalSetup?: string | string[];
    globalTeardown?: string | string[];
    '@playwright/test'?: { plugins?: PluginFactory[] };
    maxFailures?: number;
    globalTimeout?: number;
    failOnFlakyTests?: boolean;
    forbidOnly?: boolean;
    reportSlowTests?: { max?: number; threshold?: number } | null;
  };
const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const snapshotModes = new Set<string>(['all', 'changed', 'missing', 'none']);
const sourceMethods = new Set<string>(['patch', '3way', 'overwrite']);
function normalizeArg(arg: string, i: number) {
  if (flags[i] === '--only-changed' && !process.argv[i + 3]?.match(/^[^-]/)) return '--only-changed=HEAD';
  if ((flags[i] === '--update-snapshots' || flags[i] === '-u') && !snapshotModes.has(process.argv[i + 3] ?? '')) {
    return '--update-snapshots=changed';
  }
  return arg;
}
const { values: v, positionals } = parseArgs({
  args: process.argv
    .slice(2)
    .filter((arg, i) => i <= flags.length || !arg.startsWith('--'))
    .map(normalizeArg),
  options: {
    grep: { ...str, short: 'g' },
    config: { ...str, short: 'c' },
    workers: { ...str, short: 'j' },
    retries: str,
    'max-failures': str,
    'no-deps': bool,
    'fail-on-flaky-tests': bool,
    'global-timeout': str,
    'ignore-snapshots': bool,
    x: bool,
    browser: str,
    quiet: bool,
    timeout: str,
    reporter: str,
    output: str,
    'strict-isolation': bool,
    'update-snapshots': { ...str, short: 'u' },
    'update-source-method': str,
    adaptive: bool,
    'fully-parallel': bool,
    'fast-headless': bool,
    roots: str,
    'pack-renderers': bool,
    'renderer-limit': str,
    project: { ...str, multiple: true },
    shard: str,
    headed: bool,
    trace: str,
    'repeat-each': str,
    'forbid-only': bool,
    'pass-with-no-tests': bool,
    'last-failed': bool,
    'last-failed-file': str,
    'grep-invert': { ...str, short: 'G' },
    list: bool,
    'test-list': str,
    'test-list-invert': str,
    'only-changed': str,
    tsconfig: str,
  },
  allowPositionals: true,
});
export const defaults = new Map<string, Use>();
type Cleanup = { phase: 'global setup' | 'global teardown'; load: () => Promise<() => unknown> };
const cleanups: Cleanup[] = [];
export async function finish(report: (error: Error) => void, expired?: number) {
  for (const { load, phase } of cleanups.splice(0).reverse()) {
    try {
      if (expired) report(Error(`Timed out waiting ${expired / 1000}s for the teardown for ${phase} to run`));
      const run = await load();
      const done = Promise.resolve(run());
      if (!expired) {
        await done;
        continue;
      }
      await Promise.race([done, new Promise<void>(resolve => setImmediate(resolve))]);
      return;
    } catch (error) {
      report(errorOf(error));
    }
  }
}
function count(value: string | number) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw Error(`Invalid integer ${value}`);
  }
  return n;
}
function workers(value: string | number) {
  if (!/^-?\d+%?$/.test(String(value))) throw Error(`Workers ${value} must be a number or percentage.`);
  if (parseInt(String(value)) < 1) throw Error('Workers must be a positive number');
  const n = String(value).endsWith('%')
    ? Math.max(1, Math.floor((availableParallelism() * count(String(value).slice(0, -1))) / 100))
    : count(value);
  if (!n || n > 128) {
    throw Error('Workers must be 1..128');
  }
  return n;
}
const jsTsExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
function matches(file: string, patterns?: Pattern | Pattern[], fullPath?: string) {
  return [patterns].flat().some((p) => {
    if (p instanceof RegExp) {
      p.lastIndex = 0;
      return p.test(fullPath ?? file);
    }
    return p && minimatch(file, p, { matchBase: true, dot: true });
  });
}
const regexArgPattern = /^\/(.+)\/([dgimsuvy]*)$/;
function position(p: string) {
  if (regexArgPattern.test(p)) return { file: p, line: null, column: null };
  const [, file, line, column] = p.match(/^(.*?):(\d+)(?::(\d*))?$/) ?? ['', p];
  return { file, line: line ? Number(line) : null, column: column ? Number(column) : null };
}
const positions = positionals.map(position);
function paths(cwd: string) {
  return positions.map(({ file, line, column }) => ({
    pattern: file,
    file: existsSync(file) ? resolve(file) : resolve(cwd, file),
    line,
    column,
  }));
}
function filterRegex(pattern: string): RegExp {
  const literal = pattern.match(regexArgPattern);
  if (literal) return new RegExp(literal[1], literal[2] || 'i');
  return new RegExp(pattern, 'i');
}
function includes(input: ReturnType<typeof paths>[number], file: string) {
  if (!regexArgPattern.test(input.pattern) && existsSync(input.file)) {
    return input.file === file || file.startsWith(input.file + '/');
  }
  const candidate = sourceMappedFile(file);
  const re = filterRegex(input.pattern);
  return file.includes(input.pattern) || re.test(file) || candidate.includes(input.pattern) || re.test(candidate);
}
type GitIgnoreRule = { negated: boolean; dirOnly: boolean; anchored: boolean; pattern: string };
function parseGitIgnore(content: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    let body = negated ? trimmed.slice(1) : trimmed;
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.slice(0, -1);
    const anchored = body.startsWith('/') || body.includes('/');
    if (body.startsWith('/')) body = body.slice(1);
    if (body) rules.push({ negated, dirOnly, anchored, pattern: body });
  }
  return rules;
}
function matchesGitIgnoreRule(relPath: string, rule: GitIgnoreRule): boolean {
  const opts = { dot: true, matchBase: !rule.anchored };
  const target = rule.anchored ? relPath : relPath;
  if (minimatch(target, rule.pattern, opts)) return true;
  if (minimatch(target, `${rule.pattern}/**`, opts)) return true;
  if (!rule.anchored && minimatch(target, `**/${rule.pattern}/**`, { dot: true })) return true;
  return false;
}
function ignored(cwd: string, project: Project) {
  const cache = new Map<string, GitIgnoreRule[]>();
  return (path: string) => {
    if (!(project.respectGitIgnore ?? !project.testDir)) {
      return false;
    }
    let dir = cwd,
      skip = false;
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const file = resolve(dir, '.gitignore');
      if (!cache.has(file)) {
        cache.set(file, existsSync(file) ? parseGitIgnore(readFileSync(file, 'utf8')) : []);
      }
      const rel = relative(dir, resolve(cwd, path)).replaceAll(sep, '/');
      for (const rule of cache.get(file)!) {
        if (matchesGitIgnoreRule(rel, rule)) skip = !rule.negated;
      }
      dir = resolve(dir, parts[i]);
    }
    return skip;
  };
}
function directoryOrder(left: string, right: string) {
  const a = left.split(sep), b = right.split(sep);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i].localeCompare(b[i]) || Buffer.compare(Buffer.from(a[i]), Buffer.from(b[i]));
  }
  return a.length - b.length;
}
async function walkFiles(root: string, rel = '', out: string[] = []): Promise<string[]> {
  const entries = await readdir(rel ? resolve(root, rel) : root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await walkFiles(root, next, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(next);
    }
  }
  return out;
}
async function filesFor(project: Project, cwd: string) {
  const files = new Set<string>();
  const inputs = prerequisite(project) ? [] : paths(cwd);
  const selected = (file: string) => !inputs.length || inputs.some((p) => includes(p, file));
  const skip = ignored(cwd, project);
  const accepted = (relPath: string, fullPath: string) =>
    jsTsExtension.test(relPath) &&
    !matches(relPath, project.testIgnore, fullPath) &&
    matches(relPath, project.testMatch ?? defaultMatch, fullPath) &&
    !skip(relPath);
  const direct = inputs.filter((p) => !regexArgPattern.test(p.pattern) && statSync(p.file, { throwIfNoEntry: false })?.isFile());
  if (inputs.length && direct.length === inputs.length) {
    return [...new Set(direct.map(p => p.file))].sort(directoryOrder)
      .filter((f) => {
        const path = relative(cwd, f);
        return path.startsWith('../') ? !project.testDir && accepted(basename(f), f) : accepted(path, f);
      });
  }
  for (const p of await walkFiles(cwd)) {
    const file = resolve(cwd, p);
    if (accepted(p, file) && selected(file) && statSync(file, { throwIfNoEntry: false })?.isFile()) {
      files.add(file);
    }
  }
  return [...files].sort(directoryOrder);
}
const sourceMappedFiles = new Map<string, string>();
function decodeInlineSourceMap(file: string): string | undefined {
  if (!/\.(?:js|cjs|mjs)$/.test(file)) return undefined;
  try {
    const content = readFileSync(file, 'utf8');
    const match = content.match(/\/\/# sourceMappingURL=data:application\/json(?:;charset=[^;]+)?;base64,([A-Za-z0-9+/=]+)/);
    if (!match) return undefined;
    const parsed: unknown = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !('sources' in parsed) || !Array.isArray(parsed.sources)) return undefined;
    const first: unknown = parsed.sources[0];
    return typeof first === 'string' && first ? resolve(dirname(file), first) : undefined;
  } catch {
    return undefined;
  }
}
function sourceMappedFile(file: string): string {
  const cached = sourceMappedFiles.get(file);
  if (cached) return cached;
  const mapped = decodeInlineSourceMap(file) ?? file;
  sourceMappedFiles.set(file, mapped);
  return mapped;
}
function projectTags(project: Project): string[] {
  const list = project.tag === undefined ? [] : [project.tag].flat();
  for (const t of list) validateTag(t);
  return list;
}
function metadata(spec: Spec, file: string, project: Project) {
  const suiteFile = sourceMappedFile(spec.suites[0].location.file);
  const mapped = suiteFile !== spec.suites[0].location.file;
  const location = mapped ? { file: suiteFile, line: 1, column: 1 } : spec.location;
  const ownTags = [
    ...spec.suites.flatMap((s) => s.title.match(/(?<!\S)@\S+/g) ?? []),
    ...(spec.title.match(/(?<!\S)@\S+/g) ?? []),
    ...spec.suites.flatMap((s) => s.tags),
  ];
  const tags = [...projectTags(project), ...ownTags];
  const titlePath = [
    project.name ?? '',
    relative(project.rootDir ?? process.cwd(), mapped ? suiteFile : file),
    ...spec.suites.map((s) => s.title).filter(Boolean),
    spec.title,
  ];
  return {
    location,
    suiteFile,
    parents: spec.suites.filter((s) => s.title).map((s) => ({ title: s.title, ...s.location })),
    tags,
    ownTags,
    titlePath,
    title: spec.title,
    annotations: spec.suites.flatMap((s) => s.annotations),
    expectTimeout: project.expect?.timeout ?? 5000,
  };
}
function listEntry(line: string) {
  const parts = line.split(line.includes('›') ? '›' : '>').map(part => part.trim());
  let project: string | undefined;
  if (parts[0].startsWith('[')) {
    if (!parts[0].endsWith(']') || parts.length === 1) throw Error(`Malformed test description: ${line}`);
    project = parts.shift()!.slice(1, -1);
  }
  const path = position(parts.shift()!).file;
  return { project, path, parts };
}
function readList(file?: string) {
  if (!file) return;
  try {
    const entries = readFileSync(file, 'utf8').split(/\r?\n/)
      .map(s => s.trim()).filter(s => s && !s.startsWith('#')).map(listEntry);
    return Map.groupBy(entries, entry => entry.path);
  } catch (e) {
    throw Error(`${file}: Cannot read test list file: ${e instanceof Error ? e.message : String(e)}`);
  }
}
let include: ReturnType<typeof readList>, exclude: ReturnType<typeof readList>;
function listed(list: NonNullable<ReturnType<typeof readList>>, [name, file, ...titles]: string[]) {
  return list.get(file)?.some(({ project, parts }) =>
    (project === undefined || project === name) && parts.every((part, i) => part === titles[i]));
}
function grep(pattern: string, title: string) {
  const literal = pattern.match(/^\/(.*)\/([gi]*)$/);
  const expression = literal ? new RegExp(literal[1], literal[2]) : new RegExp(pattern, 'i');
  return expression.test(title);
}
function grepTitle(spec: Spec, titlePath: string[]) {
  const path = titlePath.slice(0, 2);
  for (const suite of spec.suites.slice(0, -1)) {
    if (suite.title) path.push(suite.title);
    path.push(...suite.tags);
  }
  return [...path, spec.title, ...spec.suites.at(-1)!.tags].join(' ');
}
function selected(spec: Spec, data: ReturnType<typeof metadata>, project: Project) {
  const full = grepTitle(spec, data.titlePath);
  return (
    (!project.grep || matches(full, project.grep)) &&
    !matches(full, project.grepInvert) &&
    (!include || listed(include, data.titlePath)) &&
    (!exclude || !listed(exclude, data.titlePath)) &&
    (!v.grep || grep(v.grep, full)) &&
    (!v['grep-invert'] || !grep(v['grep-invert'], full))
  );
}
function settings(spec: Spec, p: Project) {
  const base: Settings = {
    mode: p.fullyParallel || v['fully-parallel'] ? 'parallel' : 'default',
    timeout: p.timeout ?? 30000,
    retries: p.retries ?? 0,
  };
  return spec.suites.reduce((acc, s) => ({ ...acc, ...s.settings }), base);
}
function retryCount(value: Settings['retries']) {
  if (v.retries !== undefined) return { retries: count(v.retries) };
  if (!Array.isArray(value)) return { retries: count(value) };
  return { retries: Math.max(0, ...value.map((rule) => count(rule.count))), rules: value };
}
function digest(text: string) {
  return createHash('sha1').update(text).digest('hex').slice(0, 20);
}
function testId(job: Job, data: ReturnType<typeof metadata>) {
  const path = relative(job.testDir, data.suiteFile).replaceAll(sep, '/');
  const [, file, ...titles] = data.titlePath;
  const repeat = job.repeat ? ` (repeat:${job.repeat})` : '';
  const name = [file.replaceAll(sep, '/'), ...titles].join('\x1e');
  return `${digest(path)}-${digest(`[project=${job.project.id}]${name}${repeat}`)}`;
}
function testCase(job: Job, index: number, spec: Spec, data: ReturnType<typeof metadata>, config: Settings, serial: number) {
  return {
    ...data,
    id: testId(job, data),
    index,
    serial,
    ...retryCount(config.retries),
    timeout: count(v.timeout ?? config.timeout) * (spec.suites.some((s) => s.slow) ? 3 : 1),
    slowed: spec.suites.some((s) => s.slow),
    skip: spec.suites.some((s) => s.skip),
    fail: spec.suites.some((s) => s.fail),
    parallel: config.mode === 'parallel',
  };
}
type IdentifiedProject = Project & { name: string; id: string; configIndex: number };
type Job = { file: string; testDir: string; project: IdentifiedProject; phase: number; repeat: number; locations: ReturnType<typeof paths>; matches: boolean };
type Selection = Map<Spec, ReturnType<typeof metadata>>;
function atLocation(spec: Spec, locations: Job['locations']) {
  return !locations.length || locations.some(input => spec.suites.some(({location}) =>
    (input.line === null || location.line === input.line) &&
    (input.column === null || location.column === input.column) && includes(input, location.file)));
}
function matchingSpecs(job: Job, specs: Spec[]) {
  const selection: Selection = new Map();
  for (const spec of specs) {
    if (!atLocation(spec, job.locations)) continue;
    const data = metadata(spec, job.file, job.project);
    if (selected(spec, data, job.project)) selection.set(spec, data);
  }
  return selection;
}
function focusedSpecs(specs: Selection) {
  const narrowed = new Set<Suite>();
  const focused: Selection = new Map();
  for (const [spec, data] of specs) {
    const index = spec.suites.findLastIndex(s => s.only);
    if (index < 0) continue;
    focused.set(spec, data);
    for (const parent of spec.suites.slice(0, index)) narrowed.add(parent);
  }
  for (const spec of focused.keys()) {
    if (narrowed.has(spec.suites.findLast(s => s.only)!)) focused.delete(spec);
  }
  return focused;
}
function selections(jobs: Job[], initial: Map<string, Spec[]>) {
  const candidates = new Map<Job, Selection>();
  const focus = new Map<Job, Selection>();
  for (const job of jobs) {
    if (!job.matches) continue;
    const specs = matchingSpecs(job, initial.get(job.file) ?? []);
    if (specs.size) candidates.set(job, specs);
    const only = focusedSpecs(specs);
    if (only.size) focus.set(job, only);
  }
  return focus.size && !v.list ? focus : candidates;
}
function parallelized(project: Project, spec: Spec) {
  return project.fullyParallel || v['fully-parallel'] || spec.suites.some((s) => s.settings.mode === 'parallel');
}
function prerequisite(project: Project) {
  return project.cleanup || project.dependency;
}
function batchHooks(groups: Group[], parallelism: number) {
  const batches = Map.groupBy(groups, group => group.hookBatch ?? group);
  return [...batches.values()].flatMap(batch => {
    const first = batch[0];
    if (!first.hookBatch) return batch;
    const tests = batch.flatMap(group => group.tests);
    const size = Math.ceil(tests.length / parallelism);
    const result: Group[] = [];
    for (let i = 0; i < tests.length; i += size)
      result.push({ ...first, key: `${first.key}:hooks:${tests[i].index}`, tests: tests.slice(i, i + size) });
    return result;
  });
}
function groupedSelection(groups: Group[], projects: IdentifiedProject[], config: Config, failed?: Set<string>) {
  const total = count(v.shard?.split('/')[1] ?? config.shard?.total ?? 0);
  const selected = shard(total > 0 ? batchHooks(groups, total) : groups, projects, config, failed);
  return batchHooks(selected, workers(v.workers ?? config.workers ?? 1));
}
function groupsFor(job: Job, specs: Spec[], selection: Selection | undefined, profile: (spec: Spec) => string) {
  const { file, project, phase, repeat } = job;
  const profiles = new Map<string, { groups: Group[]; hooked: Group[]; hookBatch: object }>();
  const { id } = project;
  const isolated = needsNativeCache(file);
  const shared = new Map<string, Group>();
  function group(index: number, workerKey: string, bucket: Group[]) {
    const g: Group = {
      workerKey,
      workerLimit: project.workers === undefined ? undefined : workers(project.workers),
      isolated,
      file,
      key: `${id}:${relative(project.rootDir ?? process.cwd(), file)}#${repeat}:${index}`,
      tests: [],
      project: id,
      phase,
      direct: !prerequisite(project),
      envFrom: [],
      cleanup: !!project.cleanup,
      repeat,
      dependencies: project.dependencies ?? [],
    };
    bucket.push(g);
    return g;
  }
  function targetFor(spec: Spec, index: number) {
    const workerKey = `${phase}:${repeat}:${profile(spec)}`;
    const buckets = profiles.get(workerKey) ?? { groups: [], hooked: [], hookBatch: {} };
    profiles.set(workerKey, buckets);
    const parallel = parallelized(project, spec);
    const sequential = spec.suites.find(s => s.settings.mode === 'serial' || s.settings.mode === 'default');
    if (parallel && !sequential) {
      const hooks = spec.suites.some(s => s.beforeAll.length || s.afterAll.length);
      if (!hooks) return group(index, workerKey, buckets.groups);
      const target = group(index, workerKey, buckets.hooked);
      target.hookBatch = buckets.hookBatch;
      return target;
    }
    const suite = sequential && parallel ? specs.findIndex(s => s.suites.includes(sequential)) : -1;
    const key = `${workerKey}:${suite}`;
    const target = shared.get(key) ?? group(index, workerKey, buckets.groups);
    shared.set(key, target);
    return target;
  }
  for (const [index, spec] of specs.entries()) {
    const data = selection ? selection.get(spec) : metadata(spec, file, project);
    if (!data) continue;
    const config = settings(spec, project);
    const suite = spec.suites.find((s) => s.settings.mode === 'serial');
    const serial = suite ? specs.findIndex((s) => s.suites.includes(suite)) : -1;
    const target = targetFor(spec, index);
    target.tests.push(testCase(job, index, spec, data, config, serial));
  }
  return [...profiles.values()].flatMap(({groups, hooked}) => groups.concat(hooked));
}
function identified(config: Config): IdentifiedProject[] {
  const used = new Set<string>();
  return (config.projects ?? [{}]).map((p, configIndex) => {
    const name = p.name ?? config.name ?? '';
    let id = name;
    for (let n = 1; used.has(id); n++) id = name + n;
    used.add(id);
    return { ...p, name, id, configIndex };
  });
}
function linkedProjects(config: Config) {
  const projects = identified(config);
  const named = Map.groupBy(projects, p => p.name);
  function reference(owner: string, name: string, kind: 'dependencies' | 'teardowns') {
    const matches = named.get(name);
    const relation = kind === 'dependencies' ? 'depends on unknown project' : 'has unknown teardown project';
    if (!matches) throw Error(`Project '${owner}' ${relation} '${name}'`);
    if (matches.length !== 1) throw Error(`Project ${kind} should have unique names, reading ${name}`);
    return matches[0].id;
  }
  const linked = projects.map(p => ({
    ...p,
    dependencies: p.dependencies?.map(name => reference(p.name, name, 'dependencies')) ?? [],
    teardown: p.teardown ? reference(p.name, p.teardown, 'teardowns') : undefined,
  }));
  const byId = new Map(linked.map(p => [p.id, p]));
  const teardowns = new Set(linked.flatMap(p => p.teardown ? [p.teardown] : []));
  for (const id of teardowns) {
    const project = byId.get(id)!;
    if (project.dependencies.length) throw Error(`Teardown project ${project.name} must not have dependencies`);
  }
  for (const project of linked) {
    const invalid = project.dependencies.find(id => teardowns.has(id));
    if (invalid) throw Error(`Project ${project.name} must not depend on a teardown project ${byId.get(invalid)!.name}`);
  }
  return v['no-deps'] ? linked.map(p => ({ ...p, dependencies: [], teardown: undefined })) : linked;
}
function mergedUse(config: Config, project: Project): Use {
  return {
    ...config.use,
    ...Object.fromEntries(Object.entries(project.use ?? {}).filter(([, value]) => value !== undefined)),
  };
}
function matchesProject(name: string, pattern: string) {
  const query = pattern.toLocaleLowerCase();
  const label = name.toLocaleLowerCase();
  if (!query.includes('*')) return label === query;
  const pieces = query.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${pieces.join('.*')}$`, 'i').test(label);
}
function selectedProject(project: { name: string }) {
  return !v.project || v.project.some(pattern => matchesProject(project.name, pattern));
}
function selectedOutputs(config: Config, root: string) {
  const projects = identified(config);
  const selected = projects.filter(selectedProject);
  const missing = new Map<string, string>();
  for (const pattern of v.project ?? []) {
    if (!pattern.includes('*') && !selected.some(p => matchesProject(p.name, pattern)))
      missing.set(pattern.toLocaleLowerCase(), pattern);
  }
  if (missing.size || (!selected.length && v.project)) {
    const quote = (items: string[]) => items.map(name => `"${name}"`).join(', ');
    const message = missing.size ? `Project(s) ${quote([...missing.values()])} not found` : 'No projects matched';
    throw Error(`${message}. Available projects: ${quote(projects.map(p => p.name))}`);
  }
  return new Set(selected.map(p => outputDirectory({ ...config, ...p }, root)));
}
function order(config: Config) {
  const projects = linkedProjects(config);
  const sorted = new Map<string, IdentifiedProject>();
  const teardown = new Set<string>();
  const visiting = new Set<string>();
  function add(id: string) {
    if (visiting.has(id)) throw Error('Circular dependency detected between projects.');
    if (sorted.has(id)) {
      return;
    }
    visiting.add(id);
    const p = projects.find(p => p.id === id)!;
    for (const dep of p.dependencies ?? []) {
      add(dep);
    }
    sorted.set(id, { ...config, ...p, workers: p.workers, use: mergedUse(config, p) });
    if (p.teardown) {
      teardown.add(p.teardown);
      add(p.teardown);
    }
    visiting.delete(id);
  }
  for (const p of projects.filter(selectedProject)) add(p.id);
  for (const name of teardown) {
    const project = sorted.get(name)!;
    sorted.delete(name);
    sorted.set(name, project);
  }
  const deps = new Set([...sorted.values()].flatMap((p) => p.dependencies ?? []));
  return [...sorted.values()].map((p) => ({
    ...p,
    dependency: deps.has(p.id),
    cleanup: teardown.has(p.id),
  }));
}
async function hook(root: string, path: string) {
  const file = source(resolve(root, path)) ?? createRequire(resolve(root, 'package.json')).resolve(path);
  const module = await import(pathToFileURL(file).href);
  const callback = module.default?.default ?? module.default;
  if (typeof callback !== 'function') throw Error(`${relative(process.cwd(), file)}: file must export a single function.`);
  return callback;
}
function abortSignalPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
}
async function runWithAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let aborted = false;
  const result = await Promise.race([
    task,
    abortSignalPromise(signal).then(() => {
      aborted = true;
      return undefined;
    }),
  ]);
  return aborted ? undefined : result;
}
async function setupPlugins(config: object & Pick<Config, '@playwright/test'>, root: string, signal: AbortSignal) {
  const factories = config['@playwright/test']?.plugins ?? [];
  for (const entry of factories) {
    if (signal.aborted) return;
    const plugin = typeof entry === 'function' ? await runWithAbort(Promise.resolve(entry()), signal) : entry;
    if (!plugin || signal.aborted) return;
    if (typeof plugin.teardown === 'function') {
      const teardown = plugin.teardown;
      cleanups.push({ phase: 'global setup', load: async () => () => teardown.call(plugin) });
    }
    if (typeof plugin.setup === 'function') {
      await runWithAbort(Promise.resolve(plugin.setup(config, root)), signal);
    }
  }
}
async function setup(
  config: object & Pick<Config, 'globalSetup' | 'globalTeardown' | '@playwright/test'>,
  root: string,
  signal: AbortSignal,
) {
  process.env.PLAYWRIGHT_TEST = '1';
  if (v.list) {
    return;
  }
  for (const path of [config.globalTeardown ?? []].flat().reverse()) {
    cleanups.push({ phase: 'global teardown', load: async () => {
      const callback = await hook(root, path);
      return () => callback(config);
    } });
  }
  await setupPlugins(config, root, signal);
  for (const path of [config.globalSetup ?? []].flat()) {
    if (signal.aborted) return;
    const callback = await hook(root, path);
    if (signal.aborted) return;
    const cleanup = await runWithAbort(Promise.resolve(callback(config)), signal);
    if (signal.aborted) return;
    if (typeof cleanup === 'function') {
      cleanups.push({ phase: 'global setup', load: async () => () => cleanup() });
    }
  }
}
export async function workerPlan() {
  const { root, config } = await configure();
  for (const project of order(config)) defaults.set(project.id, projectUse(project));
  return buildPlan([], root, config);
}
class ConfigurationError extends Error {}
function validateTimeouts(file: string, config: Config) {
  const validate = (project: Project, key: string) => {
    const timeout = project.timeout;
    if (timeout !== undefined && (typeof timeout !== 'number' || timeout < 0))
      throw new ConfigurationError(`${relative(process.cwd(), file)}: ${key}.timeout must be a non-negative number`);
  };
  validate(config, 'config');
  config.projects?.forEach((p, index) => validate(p, `config.projects[${index}]`));
}
function configLocation() {
  const path = resolve(v.config || '.');
  if (!existsSync(path)) throw Error(`${path} does not exist`);
  if (!statSync(path).isDirectory()) return { file: path, root: dirname(path) };
  const file = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs']
    .map(ext => resolve(path, `playwright.config.${ext}`)).find(file => existsSync(file));
  return { file, root: path };
}
function validateCliModes() {
  if (v['only-changed'] && (flags.includes('--watch') || process.env.PWTEST_WATCH === '1')) {
    throw Error('--only-changed is not supported in watch mode');
  }
  if (v.tsconfig && !existsSync(v.tsconfig)) throw Error(`--tsconfig "${v.tsconfig}" does not exist`);
}
async function configure() {
  validateCliModes();
  configurePaths(v.tsconfig);
  const { file, root } = configLocation();
  const loaded = file ? await loadConfig(file) : {};
  if (file && (!loaded || typeof loaded !== 'object'))
    throw new ConfigurationError(`${relative(process.cwd(), file)}: Configuration file must export a single object`);
  const config = browserConfig(loaded);
  if (file) validateTimeouts(file, config);
  validateUpdateSnapshots(file, config.updateSnapshots);
  validateUpdateSourceMethod(file, config.updateSourceMethod);
  if (v['fast-headless']) {
    process.env.MILLWRIGHT_FAST_HEADLESS = '1';
  }
  configureOptions(config, root);
  baseURL(config);
  const full = {
    ...config,
    argv: process.argv,
    webServer: Array.isArray(config.webServer) ? null : config.webServer,
    projects: identified(config).map((p) => ({
      ...projectInfo(root, config, p),
      use: mergedUse(config, p),
    })),
  };
  return { root, file, config, initialize: (signal: AbortSignal) => setup(full, root, signal) };
}
function configureOptions(config: Config, root: string) {
  if (config.workers !== undefined && !/^-?\d+%?$/.test(String(config.workers)))
    throw Error('config.workers must be a number or percentage');
  if (config.workers !== undefined) workers(config.workers);
  if (config.tsconfig === undefined || v.tsconfig) return;
  if (typeof config.tsconfig !== 'string') throw Error('config.tsconfig must be a string');
  const path = resolve(root, config.tsconfig);
  if (!existsSync(path)) throw Error('config.tsconfig does not exist');
  configurePaths(path);
}
function browserConfig(config: Config): Config {
  const browser = v.browser?.toLowerCase();
  if (!browser) return config;
  const names = ['chromium', 'firefox', 'webkit'];
  if (browser !== 'all' && !names.includes(browser))
    throw new ConfigurationError(`Unsupported browser "${v.browser}", must be one of "all", "chromium", "firefox" or "webkit"`);
  if (config.projects)
    throw new ConfigurationError('Cannot use --browser option when configuration file defines projects. Specify browserName in the projects instead.');
  const projects = (browser === 'all' ? names : [browser]).map(name => ({ name, use: { browserName: name } }));
  return { ...config, projects };
}
const configuredReporters = new WeakMap<Config, Plan['reporter']>();
function reporters(root: string, config: Config): Plan['reporter'] {
  const existing = configuredReporters.get(config);
  if (existing) return existing;
  const value = v.reporter || config.reporter || defaultTerminal;
  const entries: Plan['reporter'] = typeof value === 'string' ? value.split(',').map((n) => [n]) : [...value];
  if (process.env.PW_TEST_REPORTER) {
    entries.push([process.env.PW_TEST_REPORTER]);
  }
  const require = createRequire(resolve(root, 'package.json'));
  const resolved: Plan['reporter'] = entries.map(([n, o]) => {
    if (['json', 'junit', 'dot', 'list', 'line', 'null', 'github'].includes(n)) {
      return [n, o];
    }
    if (['html', 'blob'].includes(n)) {
      throw Error(`Unsupported reporter: ${n}. Use npx playwright test`);
    }
    return [source(resolve(root, n)) ?? require.resolve(n), o];
  });
  configuredReporters.set(config, resolved);
  return resolved;
}
function projectUse(project: Project) {
  const use: Use = { ...project.use };
  if (v.headed) {
    use.headless = false;
  }
  if (v.trace) {
    use.trace = v.trace;
  }
  return use;
}
function baseURL(config: Config) {
  if (config.webServer && !Array.isArray(config.webServer) && config.webServer.port) {
    config.use = { baseURL: `http://localhost:${config.webServer.port}`, ...config.use };
  }
}
async function jobsFor(config: Config, root: string, initial: Map<string, Spec[]>, projects: IdentifiedProject[]) {
  const jobs: Job[] = [];
  const changed = v['only-changed'] ? changes(root, v['only-changed']) : undefined;
  for (const [phase, project] of projects.entries()) {
    project.rootDir = projectPaths(config, root).testDir;
    const cwd = resolve(root, project.testDir ?? '.');
    defaults.set(project.id, projectUse(project));
    for (const file of await filesFor(project, cwd)) {
      if (include && !prerequisite(project) && !include.has(relative(project.rootDir, file))) continue;
      if (!initial.has(file)) {
        initial.set(file, await collect(file, -1));
      }
      const locations = paths(cwd);
      const matches = (!locations.length || locations.some(p => includes(p, file))) && (!changed || affected(file, changed));
      jobs.push({ file, testDir: cwd, phase, project, repeat: 0, locations, matches });
    }
  }
  return jobs;
}
function changes(cwd: string, ref: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const root = git('rev-parse', '--show-toplevel').trim();
    const tracked = git('diff', ref, '--name-only', '-z');
    const untracked = git('ls-files', '--others', '--exclude-standard', '--full-name', '-z');
    return new Set(
      (tracked + untracked)
        .split('\0')
        .filter(Boolean)
        .map((path) => resolve(root, path)),
    );
  } catch (error) {
    const detail = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : String(error);
    throw Error(`Cannot detect changed files for --only-changed mode:\ngit diff ${ref} --name-only\n\n${detail}`);
  }
}
function shard(groups: Group[], projects: IdentifiedProject[], config: Config, failed?: Set<string>) {
  const direct = partition(groups.filter(g => g.direct), config);
  if (failed) for (const group of direct) group.tests = group.tests.filter(test => failed.has(test.id));
  const selected = new Set(direct.filter(group => group.tests.length));
  const active = new Set([...selected].map(g => g.project));
  for (const id of prerequisites(projects, active)) active.add(id);
  const included = projects.filter(p => active.has(p.id));
  const levels = stages(included);
  const result = groups.filter(g => selected.has(g) || (!g.direct && active.has(g.project)));
  const sources = environmentSources(included, new Set(result.map(g => g.project)), levels);
  const ancestors = new Map<string, string[]>();
  for (const p of included) {
    const deps = p.dependencies ?? [];
    ancestors.set(p.id, [...new Set(deps.flatMap(id => [id, ...ancestors.get(id)!]))]);
  }
  for (const g of result) {
    g.phase = levels.get(g.project) ?? -1;
    g.envFrom = sources.get(g.project)!;
    g.dependencies = ancestors.get(g.project)!;
  }
  return result;
}
let shardWeights: number[] | undefined;
function parseWeights(value?: string) {
  if (!value) return;
  const weights = value.split(':').map(part => parseInt(part, 10));
  if (weights.some(weight => Number.isNaN(weight) || weight < 0))
    throw Error(`PWTEST_SHARD_WEIGHTS="${value}" weights must be non-negative numbers`);
  return weights;
}
function shardRange(size: number, current: number, total: number, weights?: number[]) {
  if (!weights) {
    const boundary = (k: number) => Math.floor(size / total) * k + Math.min(size % total, k);
    return [boundary(current - 1), boundary(current)];
  }
  if (weights.length !== total)
    throw Error(`PWTEST_SHARD_WEIGHTS number of weights must match the shard total of ${total}`);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum) return [0, 0];
  const sizes = weights.map(weight => Math.floor(weight * size / sum));
  const remainder = size - sizes.reduce((a, b) => a + b, 0);
  const start = sizes.slice(0, current - 1).reduce((a, b) => a + b, 0) + Math.min(remainder, current - 1);
  return [start, start + sizes[current - 1] + Number(current <= remainder)];
}
function partition(groups: Group[], config: Config) {
  if (!v.shard && !config.shard) {
    return groups;
  }
  const [i, n] = v.shard?.split('/').map(count) ?? [config.shard?.current, config.shard?.total];
  if (!i || !n || i > n) {
    throw Error('Invalid shard');
  }
  const size = groups.reduce((n, g) => n + g.tests.length, 0);
  const [from, to] = shardRange(size, i, n, shardWeights);
  let offset = 0;
  return groups.filter((g) => {
    const start = offset;
    offset += g.tests.length;
    return start >= from && start < to;
  });
}
function failedPlan(error: unknown, root = process.cwd(), config: Config = {}): Plan {
  return { ...buildPlan([], root, config), errors: [errorOf(error)] };
}
function previousFailures(file: string): Set<string> | undefined {
  try {
    if (!statSync(file).isFile()) return;
    const ids: unknown = JSON.parse(readFileSync(file, 'utf8')).failedTests;
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return new Set(ids);
  } catch {
    return;
  }
}
export function lastRun(plan: Plan) {
  const override = v['last-failed-file'] ?? process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE;
  const file = override ? resolve(override) : resolve(plan.outputDir, '.last-run.json');
  return { file, failed: v['last-failed'] ? previousFailures(file) : undefined };
}
export async function prepareDiscovery() {
  let loaded: Awaited<ReturnType<typeof configure>>;
  try {
    loaded = await configure();
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    const plan = failedPlan(error);
    return { plan, outputs: new Set<string>(), preflight: async () => {}, initialize: async () => {}, collect: async () => plan };
  }
  const { config, root, initialize } = loaded;
  shardWeights = parseWeights(process.env.PWTEST_SHARD_WEIGHTS);
  const outputs = selectedOutputs(config, root);
  const plan = buildPlan([], root, config);
  let projects: IdentifiedProject[];
  async function preflight(resume: boolean) {
    if (v['repeat-each'] !== undefined) count(v['repeat-each']);
    include = readList(v['test-list']);
    exclude = readList(v['test-list-invert']);
    projects = order(config);
    if (!resume && !v.list) await clearOutput(config, root, outputs);
  }
  return { plan, outputs, preflight, initialize, collect: (failed?: Set<string>) => collectPlan(loaded, projects, failed) };
}
function selectJobs(jobs: Job[], initial: Map<string, Spec[]>, selected: Map<Job, Selection>, required: Set<string>) {
  const profile = workerProfiles();
  function create(job: Job, selection?: Selection) {
    const cli = prerequisite(job.project) ? undefined : v['repeat-each'];
    const repeats = count(cli ?? job.project.repeatEach ?? 1);
    const specs = initial.get(job.file) ?? [];
    const groups = groupsFor(job, specs, selection, profile);
    for (let repeat = 1; repeat < repeats; repeat++) {
      groups.push(...groupsFor({ ...job, repeat }, specs, selection, profile));
    }
    return groups;
  }
  return jobs.flatMap(job => {
    if (required.has(job.project.id)) return create(job);
    const selection = selected.get(job);
    return selection ? create({ ...job, project: { ...job.project, dependency: false, cleanup: false } }, selection) : [];
  });
}
function declarationError(message: string, { file, line, column }: Spec['location']) {
  const error = Error(message);
  error.stack = `${message}\n    at ${pathToFileURL(file).href}:${line}:${column}`;
  return error;
}
function focusedDeclarations(specs: Spec[], path: string, source: string, depth = 1): Error[] {
  const suites: Error[] = [], tests: Error[] = [];
  for (const [item, children] of Map.groupBy(specs, spec => spec.suites[depth])) {
    const test = depth === children[0].suites.length - 1;
    const title = test ? `${path} ${children[0].title}` : [path, item.title].filter(Boolean).join(' ');
    if (item.only) {
      const message = `Error: item focused with '.only' is not allowed due to the ${source}: "${title}"`;
      (test ? tests : suites).push(declarationError(message, item.location));
    }
    if (!test) suites.push(...focusedDeclarations(children, title, source, depth + 1));
  }
  return suites.concat(tests);
}
function focusErrors(selected: Map<Job, Selection>, required: Set<string>, root: string, file?: string) {
  const config = file ? `'${relative(root, file)}'` : 'the Playwright configuration file';
  const source = v['forbid-only'] ? "'--forbid-only' CLI flag" : `'forbidOnly' option in ${config}`;
  const errors: Error[] = [];
  for (const [job, selection] of selected) {
    if (required.has(job.project.id)) continue;
    const items = focusedDeclarations([...selection.keys()], relative(root, job.file), source);
    const repeats = count(v['repeat-each'] ?? job.project.repeatEach ?? 1);
    for (let i = 0; i < Math.max(1, repeats); i++) errors.push(...items);
  }
  return errors;
}
function duplicateTitles(root: string, specs: Spec[]) {
  const errors: Error[] = [];
  const seen = new Map<string, Spec>();
  for (const spec of specs) {
    const title = [...spec.suites.map(s => s.title).filter(Boolean), spec.title].join(' › ');
    const previous = seen.get(title)?.location;
    seen.set(title, spec);
    if (!previous) continue;
    const first = `${relative(root, previous.file)}:${previous.line}`;
    errors.push(declarationError(`Error: duplicate test title "${title}", first declared in ${first}`, spec.location));
  }
  return errors;
}
function allowEmpty(config: Config) {
  return include || exclude || v['pass-with-no-tests'] || v['only-changed'] || v.shard || config.shard;
}
async function collectPlan({ config, root, file }: Awaited<ReturnType<typeof configure>>, projects: IdentifiedProject[], failed?: Set<string>) {
  const initial = new Map<string, Spec[]>();
  const jobs = await jobsFor(config, root, initial, projects);
  const { testDir } = projectPaths(config, root);
  const errors = [...initial.values()].flatMap(specs => duplicateTitles(testDir, specs));
  errors.push(...entryImportErrors(testDir, initial));
  if (!errors.length) errors.push(...parameterErrors(initial));
  if (errors.length) return { ...buildPlan([], root, config), errors };
  const selected = selections(jobs, initial);
  const required = prerequisites(projects, [...selected.keys()].map(job => job.project.id));
  if (config.forbidOnly || v['forbid-only']) {
    const errors = focusErrors(selected, required, testDir, file);
    if (errors.length) return { ...buildPlan([], root, config), errors };
  }
  const byWorker = Map.groupBy(selectJobs(jobs, initial, selected, required), group => group.workerKey);
  const groups = groupedSelection([...byWorker.values()].flat(), projects, config, failed);
  if (!groups.length && !allowEmpty(config)) {
    throw Error(
      'No tests found' +
        (positionals.length
          ? '.\nMake sure that arguments are regular expressions matching test files.\nYou may need to escape symbols like "$" or "*" and quote the arguments.'
          : ''),
    );
  }
  return buildPlan(groups, root, config);
}
function outputDirectory(project: Config, root: string) {
  return v.output ? resolve(v.output) : configuredOutput(project, root);
}
function configuredOutput(project: Config, root: string) {
  if (project.outputDir !== undefined) return resolve(root, project.outputDir);
  return resolve(packageRoot(root), 'test-results');
}
async function clearOutput(config: Config, root: string, selected: Set<string>) {
  const protectedPaths = [import.meta.dirname];
  const roots = new Set(selected);
  for (const project of identified(config)) {
    const testDir = resolve(root, project.testDir ?? config.testDir ?? '.');
    protectedPaths.push(testDir, resolve(root, project.snapshotDir ?? config.snapshotDir ?? testDir));
    const output = configuredOutput({ ...config, ...project }, root);
    if (selected.has(output) || ![...selected].some(parent => output.startsWith(parent + sep))) continue;
    if (!selectedProject(project)) {
      if (lstatSync(output, { throwIfNoEntry: false })) protectedPaths.push(output);
    } else if (v.output) {
      roots.add(output);
    }
  }
  await clearDirectories(root, roots, protectedPaths);
}
function projectPaths(project: Config, root: string) {
  return {
    testDir: resolve(root, project.testDir ?? '.'),
    outputDir: outputDirectory(project, root),
  };
}
function validateUpdateSnapshots(file: string | undefined, value: unknown) {
  if (v['update-snapshots'] !== undefined && !snapshotModes.has(v['update-snapshots'])) {
    throw Error(`Invalid --update-snapshots value "${v['update-snapshots']}". Must be one of "all", "changed", "missing" or "none".`);
  }
  if (!file || value === undefined) return;
  if (typeof value !== 'string' || !snapshotModes.has(value)) {
    throw new ConfigurationError(`${relative(process.cwd(), file)}: config.updateSnapshots must be one of "all", "changed", "missing" or "none"`);
  }
}
function updateSnapshotsMode(config: Config): UpdateSnapshots {
  const raw = v['update-snapshots'] ?? config.updateSnapshots ?? 'missing';
  if (raw === 'all' || raw === 'changed' || raw === 'missing' || raw === 'none') return raw;
  return 'missing';
}
function validateUpdateSourceMethod(file: string | undefined, value: unknown) {
  if (v['update-source-method'] !== undefined && !sourceMethods.has(v['update-source-method'])) {
    throw Error(`Invalid --update-source-method value "${v['update-source-method']}". Must be one of "patch", "3way" or "overwrite".`);
  }
  if (!file || value === undefined) return;
  if (typeof value !== 'string' || !sourceMethods.has(value)) {
    throw new ConfigurationError(`${relative(process.cwd(), file)}: config.updateSourceMethod must be one of "patch", "3way" or "overwrite"`);
  }
}
function updateSourceMethodMode(config: Config): UpdateSourceMethod {
  const raw = v['update-source-method'] ?? config.updateSourceMethod ?? 'patch';
  if (raw === 'patch' || raw === '3way' || raw === 'overwrite') return raw;
  return 'patch';
}
function resolveStylePath(stylePath: string | string[] | undefined, root: string) {
  if (!stylePath) return;
  return Array.isArray(stylePath) ? stylePath.map(p => resolve(root, p)) : resolve(root, stylePath);
}
function stripNonConfigScreenshotOptions(opts: ScreenshotConfigOptions | undefined): ScreenshotConfigOptions {
  if (!opts) return {};
  const blocked = new Set(['clip', 'fullPage', 'mask', 'maskColor', 'omitBackground', 'signal']);
  return Object.fromEntries(Object.entries(opts).filter(([k]) => !blocked.has(k)));
}
function mergedScreenshotOptions(config: Config, p: Project, root: string): ScreenshotConfigOptions {
  const merged: ScreenshotConfigOptions = {
    ...stripNonConfigScreenshotOptions(config.expect?.toHaveScreenshot),
    ...stripNonConfigScreenshotOptions(p.expect?.toHaveScreenshot),
  };
  if (merged.stylePath) merged.stylePath = resolveStylePath(merged.stylePath, root);
  return merged;
}
function snapshotSettings(config: Config, p: Project, project: Project, root: string) {
  const toHaveScreenshot = mergedScreenshotOptions(config, p, root);
  const toMatchSnapshot: SnapshotComparatorOptions = { ...config.expect?.toMatchSnapshot, ...p.expect?.toMatchSnapshot };
  const toMatchAriaSnapshot: AriaSnapshotConfig = { ...config.expect?.toMatchAriaSnapshot, ...p.expect?.toMatchAriaSnapshot };
  const expect = { ...config.expect, ...p.expect };
  const ariaChildren: AriaChildrenMode | undefined = toMatchAriaSnapshot.children;
  return {
    ignoreSnapshots: Boolean(v['ignore-snapshots'] || (p.ignoreSnapshots ?? config.ignoreSnapshots)),
    snapshotPathTemplate: project.snapshotPathTemplate,
    screenshotTemplate: toHaveScreenshot.pathTemplate,
    ariaTemplate: toMatchAriaSnapshot.pathTemplate,
    ariaChildren,
    snapshotDir: resolve(root, project.snapshotDir ?? project.testDir ?? '.'),
    toPass: expect.toPass,
    toMatchSnapshot,
    toHaveScreenshot,
  };
}
function projectURL(p: Project, config: Config) {
  return p.use?.baseURL ?? config.use?.baseURL;
}
function projectInfo(root: string, config: Config, p: IdentifiedProject) {
  const project = { ...config, ...p };
  return {
    name: p.name,
    id: p.id,
    baseURL: projectURL(p, config),
    ...snapshotSettings(config, p, project, root),
    metadata: project.metadata ?? {},
    ...projectPaths(project, root),
    retries: retryCount(project.retries ?? 0).retries,
    timeout: count(v.timeout ?? project.timeout ?? 30000),
    repeatEach: count(project.repeatEach ?? 1),
    dependencies: project.dependencies ?? [],
    testMatch: [project.testMatch ?? defaultMatch].flat().map(String),
    testIgnore: [project.testIgnore ?? []].flat().map(String),
  };
}
export function reporterPlan(plan: Plan) {
  if (v['repeat-each'] === undefined || plan.errors) return plan;
  const repeatEach = count(v['repeat-each']);
  const roots = new Set(plan.groups.filter(g => g.direct).map(g => g.project));
  return { ...plan, projects: plan.projects.map(p => roots.has(p.id) ? { ...p, repeatEach } : p) };
}
function slowTestsConfig(value: Config['reportSlowTests']): Plan['reportSlowTests'] {
  if (value === null) return null;
  return { max: value?.max ?? 5, threshold: value?.threshold ?? 300_000 };
}
function retryStrategy(value: Config['retryStrategy']): Plan['retryStrategy'] {
  return value === 'isolated' || value === 'deferred' ? value : 'immediate';
}
function buildPlan(groups: Group[], root: string, config: Config): Plan {
  const projects = identified(config).map(p => projectInfo(root, config, p));
  const first = projects.find(selectedProject);
  const limits = {
    groups,
    workers: workers(v.workers ?? config.workers ?? 1),
    maxFailures: v.x ? 1 : count(v['max-failures'] ?? config.maxFailures ?? 0),
  };
  return {
    ...limits,
    metadata: { ...config.metadata, actualWorkers: workerCapacity(limits) },
    argv: process.argv,
    retryStrategy: retryStrategy(config.retryStrategy),
    rootDir: projectPaths(config, root).testDir,
    configDir: root,
    webServer: config.webServer,
    preserveOutput: config.preserveOutput,
    quiet: !!(v.quiet || config.quiet),
    projects,
    list: !!v.list,
    reporter: reporters(root, config),
    globalTimeout: count(v['global-timeout'] ?? config.globalTimeout ?? 0),
    failOnFlakyTests: !!(v['fail-on-flaky-tests'] || config.failOnFlakyTests),
    outputDir: first?.outputDir ?? outputDirectory(config, root),
    updateSnapshots: updateSnapshotsMode(config),
    updateSourceMethod: updateSourceMethodMode(config),
    reportSlowTests: slowTestsConfig(config.reportSlowTests),
  };
}
