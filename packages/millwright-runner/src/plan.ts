import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { glob } from 'node:fs/promises';
import { dirname, resolve, relative, basename } from 'node:path';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { minimatch } from 'minimatch';
import type { Spec, Use, Settings, Identity } from './dsl.ts';
import { collect, source } from './loader.ts';
export type Case = Pick<Identity, 'title' | 'tags' | 'annotations' | 'titlePath' | 'expectTimeout'> & {
  index: number;
  retries: number;
  timeout: number;
  skip: boolean;
  fail: boolean;
  serial: number;
};
export type Group = {
  file: string;
  key: string;
  tests: Case[];
  project: string;
  repeat: number;
  phase: number;
  dependencies: string[];
};
export type Plan = {
  groups: Group[];
  workers: number;
  maxFailures: number;
  globalTimeout: number;
  failOnFlakyTests: boolean;
  reporter: [string, object?][];
  outputDir: string;
  list: boolean;
};
type Pattern = string | RegExp;
type Project = Partial<Settings> & {
  name?: string;
  testDir?: string;
  use?: Use;
  fullyParallel?: boolean;
  testMatch?: Pattern | Pattern[];
  testIgnore?: Pattern | Pattern[];
  dependencies?: string[];
  teardown?: string;
  expect?: { timeout?: number };
};
type Config = Project & {
  workers?: string | number;
  reporter?: string | Plan['reporter'];
  projects?: Project[];
  globalSetup?: string | string[];
  globalTeardown?: string | string[];
  maxFailures?: number;
  globalTimeout?: number;
  failOnFlakyTests?: boolean;
  outputDir?: string;
  repeatEach?: number;
  forbidOnly?: boolean;
};
const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const { values: v, positionals } = parseArgs({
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
    'update-snapshots': { ...bool, short: 'u' },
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
    'grep-invert': str,
    list: bool,
  },
  allowPositionals: true,
});
export const initial = new Map<string, Spec[]>();
export const defaults = new Map<string, Use>();
const cleanups: (() => Promise<void>)[] = [];
export async function finish() {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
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
  const n = String(value).endsWith('%')
    ? Math.max(1, Math.floor((availableParallelism() * count(String(value).slice(0, -1))) / 100))
    : count(value);
  if (!n || n > 128) {
    throw Error('Workers must be 1..128');
  }
  return n;
}
function matches(file: string, patterns?: Pattern | Pattern[]) {
  return [patterns].flat().some((p) => {
    if (p instanceof RegExp) {
      p.lastIndex = 0;
      return p.test(file);
    }
    return p && minimatch(file, p, { matchBase: true });
  });
}
const positions = positionals.map((p) => {
  const [, file, line] = p.match(/^(.*?):(\d+)(?::\d+)?$/) ?? ['', p];
  return { file, line: Number(line) };
});
function paths(cwd: string) {
  return positions.map(({ file, line }) => ({
    pattern: file,
    file: existsSync(file) ? resolve(file) : resolve(cwd, file),
    line,
  }));
}
function includes(input: ReturnType<typeof paths>[number], file: string) {
  if (existsSync(input.file)) {
    return input.file === file || file.startsWith(input.file + '/');
  }
  return file.includes(input.pattern) || new RegExp(input.pattern, 'i').test(file);
}
async function filesFor(project: Project, cwd: string) {
  const files = new Set<string>();
  const inputs = paths(cwd);
  const selected = (file: string) => !inputs.length || inputs.some((p) => includes(p, file));
  const accepted = (file: string) =>
    !matches(file, project.testIgnore) &&
    matches(file, project.testMatch ?? '**/*.{spec,test}.{ts,js,mjs,cjs,mts}');
  const direct = inputs.filter((p) => statSync(p.file, { throwIfNoEntry: false })?.isFile());
  if (inputs.length && direct.length === inputs.length) {
    return direct
      .map((p) => p.file)
      .filter((f) => {
        const path = relative(cwd, f);
        return path.startsWith('../') ? !project.testDir && accepted(basename(f)) : accepted(path);
      });
  }
  for await (const p of glob('**/*', { cwd, exclude: ['**/node_modules/**', '.git/**'] })) {
    const file = resolve(cwd, p);
    if (accepted(p) && selected(file) && statSync(file).isFile()) {
      files.add(file);
    }
  }
  return [...files].sort();
}
function metadata(spec: Spec, file: string, project: Project) {
  const tags = spec.suites.flatMap((s) => s.tags);
  const titlePath = [
    project.name ?? '',
    relative(process.cwd(), file),
    ...spec.suites.map((s) => s.title).filter(Boolean),
    spec.title,
  ];
  return {
    tags,
    titlePath,
    title: spec.title,
    annotations: spec.suites.flatMap((s) => s.annotations),
    expectTimeout: project.expect?.timeout ?? 5000,
  };
}
function selected(spec: Spec, data: ReturnType<typeof metadata>, focused: boolean) {
  const full = [...data.titlePath, ...data.tags].join(' ');
  const match = (pat: string) => [full, spec.title].some((x) => new RegExp(pat).test(x));
  return (
    (!focused || spec.suites.some((s) => s.only)) &&
    (!v.grep || match(v.grep)) &&
    (!v['grep-invert'] || !match(v['grep-invert']))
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
function testCase(
  index: number,
  spec: Spec,
  data: ReturnType<typeof metadata>,
  config: Settings,
  serial: number,
) {
  return {
    ...data,
    index,
    serial,
    retries: count(v.retries ?? config.retries),
    timeout: count(v.timeout ?? config.timeout) * (spec.suites.some((s) => s.slow) ? 3 : 1),
    skip: spec.suites.some((s) => s.skip),
    fail: spec.suites.some((s) => s.fail),
  };
}
type Job = { file: string; project: Project; phase: number; repeat: number; lines: number[] };
function parallelized(project: Project, spec: Spec) {
  return (
    project.fullyParallel || v['fully-parallel'] || spec.suites.some((s) => s.settings.mode === 'parallel')
  );
}
function groupsFor({ file, project, phase, repeat, lines }: Job, specs: Spec[], focused: boolean) {
  const groups: Group[] = [];
  const name = project.name ?? '';
  const serials = new Map<object, Group>();
  let normal: Group | undefined;
  function group(index: number) {
    const g: Group = {
      file,
      key: `${name}:${relative(process.cwd(), file)}#${repeat}:${index}`,
      tests: [],
      project: name,
      phase,
      repeat,
      dependencies: project.dependencies ?? [],
    };
    groups.push(g);
    return g;
  }
  for (const [index, spec] of specs.entries()) {
    const data = metadata(spec, file, project);
    if (!selected(spec, data, focused) || (lines.length && !lines.includes(spec.line))) {
      continue;
    }
    const config = settings(spec, project);
    const suite = spec.suites.find((s) => s.settings.mode === 'serial');
    const serial = suite ? specs.findIndex((s) => s.suites.includes(suite)) : -1;
    const parallel = parallelized(project, spec);
    let target: Group;
    if (!parallel) {
      target = normal ??= group(index);
    } else if (suite) {
      target = serials.get(suite) ?? group(index);
      serials.set(suite, target);
    } else {
      target = group(index);
    }
    target.tests.push(testCase(index, spec, data, config, serial));
  }
  return groups;
}
function order(config: Config) {
  const projects = (config.projects ?? [{}]).map((p) =>
    v['no-deps'] ? { ...p, dependencies: [], teardown: undefined } : p,
  );
  const sorted = new Map<string, Project>();
  const teardown = new Set<string>();
  function add(name: string, stack: string[]) {
    if (stack.includes(name)) {
      throw Error('Project cycle: ' + name);
    }
    if (sorted.has(name)) {
      return;
    }
    const p = projects.find((p) => (p.name ?? '') === name);
    if (!p) {
      throw Error('Unknown project ' + name);
    }
    for (const dep of p.dependencies ?? []) {
      add(dep, [...stack, name]);
    }
    sorted.set(name, { ...config, ...p, use: { ...config.use, ...p.use } });
    if (p.teardown) {
      teardown.add(p.teardown);
    }
  }
  for (const name of v.project ?? projects.map((p) => p.name ?? '')) {
    add(name, []);
  }
  for (const name of teardown) {
    sorted.delete(name);
    add(name, []);
  }
  return [...sorted.values()];
}
async function hook(root: string, path: string) {
  const module = await import(source(resolve(root, path)) ?? path);
  return module.default?.default ?? module.default;
}
async function setup(config: Config, root: string) {
  if (v.list) {
    return;
  }
  for (const path of [config.globalTeardown ?? []].flat()) {
    cleanups.push(async () => {
      await (
        await hook(root, path)
      )(config);
    });
  }
  for (const path of [config.globalSetup ?? []].flat()) {
    const cleanup = await (await hook(root, path))(config);
    if (typeof cleanup === 'function') {
      cleanups.push(() => cleanup());
    }
  }
}
async function configure(resume: boolean) {
  const file =
    v.config ??
    ['ts', 'js', 'mjs', 'cjs', 'mts'].map((ext) => `playwright.config.${ext}`).find((p) => existsSync(p));
  const loaded = file ? (await import(pathToFileURL(file).href)).default : {};
  const config: Config = loaded?.default ?? loaded;
  const root = file ? dirname(resolve(file)) : process.cwd();
  if (v['fast-headless']) {
    process.env.MILLWRIGHT_FAST_HEADLESS = '1';
  }
  if (!resume) {
    await setup(config, root);
  }
  return { root, config: browserConfig(config) };
}
function browserConfig(config: Config): Config {
  if (!v.browser) {
    return config;
  }
  const names = ['chromium', 'firefox', 'webkit'];
  if (v.browser === 'all') {
    const projects = (config.projects ?? [{}]).flatMap((p) =>
      names.map((browserName) => ({
        ...p,
        name: [p.name, browserName].filter(Boolean).join('-'),
        use: { ...p.use, browserName },
        dependencies: p.dependencies?.map((d) => `${d}-${browserName}`),
        teardown: p.teardown ? `${p.teardown}-${browserName}` : undefined,
      })),
    );
    return { ...config, projects };
  }
  if (!names.includes(v.browser)) {
    throw Error('Unknown browser ' + v.browser);
  }
  return config;
}
function reporters(root: string, config: Config): Plan['reporter'] {
  const value = v.reporter ?? config.reporter ?? 'list';
  const entries: Plan['reporter'] = typeof value === 'string' ? value.split(',').map((n) => [n]) : value;
  const require = createRequire(resolve(root, 'package.json'));
  return entries.map(([n, o]) => {
    if (['json', 'junit', 'html', 'dot', 'list', 'line', 'null', 'blob', 'github'].includes(n)) {
      return [n, o];
    }
    return [source(resolve(root, n)) ?? require.resolve(n), o];
  });
}
function projectUse(project: Project, root: string) {
  const use: Use = { ...project.use, configDir: root };
  if (v.browser && v.browser !== 'all') {
    use.browserName = v.browser;
  }
  if (v.headed) {
    use.headless = false;
  }
  if (v.trace) {
    use.trace = v.trace;
  }
  return use;
}
async function jobsFor(config: Config, root: string) {
  const jobs: Job[] = [];
  const repeats = count(v['repeat-each'] ?? config.repeatEach ?? 1);
  for (const [phase, project] of order(config).entries()) {
    const cwd = resolve(root, project.testDir ?? '.');
    defaults.set(project.name ?? '', projectUse(project, root));
    for (const file of await filesFor(project, cwd)) {
      if (!initial.has(file)) {
        initial.set(file, await collect(file, 0));
      }
      const lines = paths(cwd)
        .filter((p) => includes(p, file) && p.line)
        .map((p) => p.line);
      for (let repeat = 0; repeat < repeats; repeat++) {
        jobs.push({ file, phase, project, repeat, lines });
      }
    }
  }
  return jobs;
}
function shard(groups: Group[]) {
  if (!v.shard) {
    return groups;
  }
  const [i, n] = v.shard.split('/').map(count);
  if (!i || !n || i > n) {
    throw Error('Invalid shard');
  }
  return groups.filter((_, j) => j % n === i - 1);
}
export async function discover(resume = false): Promise<Plan> {
  const { config, root } = await configure(resume);
  const jobs = await jobsFor(config, root);
  const focused = [...initial.values()].some((specs) => specs.some((s) => s.suites.some((x) => x.only)));
  if (focused && (config.forbidOnly || v['forbid-only'])) {
    throw Error('Focused tests forbidden');
  }
  const groups = shard(jobs.flatMap((job) => groupsFor(job, initial.get(job.file) ?? [], focused)));
  const used = new Set(groups.map((g) => g.file));
  for (const file of initial.keys()) {
    if (!used.has(file)) {
      initial.delete(file);
    }
  }
  if (!groups.length && !v['pass-with-no-tests']) {
    throw Error('No tests found');
  }
  return buildPlan(groups, root, config);
}
function buildPlan(groups: Group[], root: string, config: Config) {
  return {
    groups,
    list: !!v.list,
    workers: workers(v.workers ?? config.workers ?? 1),
    reporter: reporters(root, config),
    maxFailures: v.x ? 1 : count(v['max-failures'] ?? config.maxFailures ?? 0),
    globalTimeout: count(v['global-timeout'] ?? config.globalTimeout ?? 0),
    failOnFlakyTests: !!(v['fail-on-flaky-tests'] || config.failOnFlakyTests),
    outputDir: resolve(root, v.output ?? config.outputDir ?? 'test-results'),
  };
}
