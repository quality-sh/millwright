import { existsSync, globSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Spec, Use, Settings } from './dsl.ts';
import { collect } from './loader.ts';

export type Case = {
  title: string;
  index: number;
  retries: number;
  timeout: number;
  skip: boolean;
  fail: boolean;
};
export type Group = { file: string; key: string; tests: Case[]; serial: boolean };
export type Plan = {
  groups: Group[];
  workers: number;
  maxFailures: number;
  reporter: string;
  outputDir: string;
};
type Config = Partial<Settings & Plan> & { testDir?: string; use?: Use; fullyParallel?: boolean };
const { values, positionals } = parseArgs({
  options: {
    grep: { type: 'string', short: 'g' },
    config: { type: 'string', short: 'c' },
    workers: { type: 'string', short: 'j' },
    retries: { type: 'string' },
    'max-failures': { type: 'string' },
    timeout: { type: 'string' },
    reporter: { type: 'string' },
    output: { type: 'string' },
    'strict-isolation': { type: 'boolean' },
    'update-snapshots': { type: 'boolean' },
    adaptive: { type: 'boolean' },
    'fully-parallel': { type: 'boolean' },
    'fast-headless': { type: 'boolean' },
  },
  allowPositionals: true,
});
export const initial = new Map<string, Spec[]>();
export let defaults: Use = {};
const filter = new RegExp(values.grep ?? '');
function selected(spec: Spec, focused: boolean) {
  return filter.test(spec.title) && (!focused || spec.suites.some((s) => s.only));
}
function count(value: string | number) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw Error(`Invalid non-negative integer: ${value}`);
  }
  return parsed;
}
function settings(spec: Spec, config: Config) {
  const mode: Settings['mode'] = config.fullyParallel || values['fully-parallel'] ? 'parallel' : 'default';
  const base: Settings = { mode, timeout: config.timeout ?? 30000, retries: config.retries ?? 0 };
  return spec.suites.reduce((acc, s) => ({ ...acc, ...s.settings }), base);
}
function groupsFor(file: string, specs: Spec[], config: Config, focused: boolean) {
  const groups: Group[] = [];
  let previous = -1;
  for (const [index, spec] of specs.entries()) {
    if (!selected(spec, focused)) {
      continue;
    }
    const { mode, timeout, retries } = settings(spec, config);
    const serial = spec.suites.find((s) => s.settings.mode === 'serial');
    const key = serial ? specs.findIndex((s) => s.suites.includes(serial)) : -1;
    if (!groups.length || mode === 'parallel' || key !== previous) {
      groups.push({
        file,
        key: `${relative(process.cwd(), file)}#${index}`,
        tests: [],
        serial: mode === 'serial',
      });
    }
    previous = mode === 'parallel' ? -2 : key;
    groups[groups.length - 1].tests.push({
      index,
      title: spec.title,
      retries: count(values.retries ?? retries),
      timeout: count(values.timeout ?? timeout) * (spec.suites.some((s) => s.slow) ? 3 : 1),
      skip: spec.suites.some((s) => s.skip),
      fail: spec.suites.some((s) => s.fail),
    });
  }
  return groups;
}
async function configure() {
  const file =
    values.config ?? ['ts', 'js', 'mjs'].map((ext) => `playwright.config.${ext}`).find((p) => existsSync(p));
  const config: Config = file ? (await import(pathToFileURL(file).href)).default : {};
  const root = file ? dirname(resolve(file)) : process.cwd();
  defaults = config.use ?? {};
  if (values['fast-headless']) {
    process.env.MILLWRIGHT_FAST_HEADLESS = '1';
  }
  const workers = Number(values.workers ?? config.workers ?? 1);
  if (!validWorkers(workers)) {
    throw Error('Workers must be 1..128');
  }
  const reporter = values.reporter ?? config.reporter ?? 'list';
  return { config, root, workers, reporter: reporter.startsWith('.') ? resolve(root, reporter) : reporter };
}
function validWorkers(count: number) {
  return Number.isInteger(count) && count >= 1 && count <= 128;
}
export async function discover(): Promise<Plan> {
  const { config, root, workers, reporter } = await configure();
  const cwd = resolve(root, config.testDir ?? '.');
  const files = positionals.length
    ? positionals.map((p) => (existsSync(p) ? resolve(p) : resolve(cwd, p)))
    : globSync('**/*.{spec,test}.{ts,js,mjs,cjs,mts}', { cwd, exclude: ['**/node_modules/**'] })
        .sort()
        .map((p) => resolve(cwd, p));
  for (const file of files) {
    initial.set(file, await collect(file, -1));
  }
  const focused = [...initial.values()].some((specs) => specs.some((s) => s.suites.some((x) => x.only)));
  const groups = [...initial].flatMap(([file, specs]) => groupsFor(file, specs, config, focused));
  if (!groups.length) {
    throw Error('No tests found');
  }
  return {
    groups,
    workers,
    reporter,
    maxFailures: count(values['max-failures'] ?? config.maxFailures ?? 0),
    outputDir: resolve(root, values.output ?? config.outputDir ?? 'test-results'),
  };
}
