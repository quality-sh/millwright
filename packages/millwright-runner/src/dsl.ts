import { AsyncLocalStorage } from 'node:async_hooks';
import { parentPort } from 'node:worker_threads';
import { mkdirSync, lstatSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { expect } from './expect.ts';
import { dirname, resolve, sep } from 'node:path';
import type { BrowserContextOptions, LaunchOptions } from 'playwright-core';

export type Values = Record<string, unknown>;
export type Body = (args: Values, info: ActiveTest) => unknown;
export type Settings = {
  mode: 'default' | 'serial' | 'parallel';
  retries: number;
  timeout: number;
};
export interface Use extends BrowserContextOptions, Values {
  launchOptions?: LaunchOptions;
  contextOptions?: BrowserContextOptions;
  trace?: string | { mode: string };
  actionTimeout?: number;
  navigationTimeout?: number;
  channel?: string;
  headless?: boolean;
  configDir?: string;
  exposeClock?: boolean;
  screenshot?: string;
}
export type Status = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
export type Attachment = { name: string; path?: string; body?: Uint8Array; contentType: string };
export type Identity = {
  titlePath: string[];
  tags: string[];
  annotations: Values[];
  project: { name: string; outputDir: string };
  repeatEachIndex: number;
  expectTimeout: number;
  file: string;
  title: string;
  workerIndex: number;
  parallelIndex: number;
  retry: number;
  outputDir: string;
};
class StepSkip extends Error {}
export class Skip extends Error {}
export class Deadline extends Error {}
export function errorOf(e: unknown) {
  return e instanceof Error ? e : new Error(String(e));
}
export function inside(root: string, ...parts: string[]) {
  const path = resolve(root, ...parts);
  if (!path.startsWith(resolve(root) + sep)) {
    throw Error('Path outside artifact directory');
  }
  checkPath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return path;
}
export function checkPath(path: string) {
  for (let p = resolve(path); p !== dirname(p); p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Error('Symlink in artifact path');
    }
  }
}
export class ActiveTest {
  declare titlePath: string[];
  declare tags: string[];
  declare annotations: Values[];
  declare project: Identity['project'] & { use?: Use };
  declare expectTimeout: number;
  env = { ...process.env };
  get duration() {
    return Date.now() - this.started;
  }
  get error() {
    return this.errors[0];
  }
  snapshotPath(...parts: string[]) {
    return inside(`${this.file}-snapshots`, ...parts);
  }
  skip(condition = true, reason = 'Skipped') {
    if (condition) {
      throw new Skip(reason);
    }
  }
  fixme = this.skip;
  slow(condition = true) {
    if (condition) {
      this.setTimeout(this.timeout * 3);
    }
  }
  fail(condition = true) {
    if (condition) {
      this.expectedStatus = 'failed';
    }
  }
  declare file: string;
  declare title: string;
  declare outputDir: string;
  declare parallelIndex: number;
  declare workerIndex: number;
  declare retry: number;
  status: Status = 'passed';
  expectedStatus: Status = 'passed';
  errors: Error[] = [];
  attachments: Attachment[] = [];
  timeout = 0;
  started = Date.now();
  timer?: NodeJS.Timeout;
  deadline = Promise.withResolvers<never>();
  config: { projects: { outputDir: string }[] };
  constructor(id: Identity) {
    Object.assign(this, id);
    this.env.TEST_WORKER_INDEX = String(id.workerIndex);
    this.env.TEST_PARALLEL_INDEX = String(id.parallelIndex);
    const outputDir = dirname(dirname(id.outputDir));
    this.config = { projects: [{ outputDir }] };
  }
  setTimeout(ms: number) {
    clearTimeout(this.timer);
    this.timeout = ms;
    if (ms > 0) {
      this.timer = setTimeout(
        () => this.deadline.reject(new Deadline(`Test timeout of ${ms}ms exceeded.`)),
        ms + this.started - Date.now(),
      );
    }
  }
  record(e: unknown) {
    if (e instanceof Skip && !this.errors.length) {
      this.status = 'skipped';
      this.expectedStatus = 'skipped';
      return;
    }
    this.errors.push(errorOf(e));
    if (this.status !== 'timedOut') {
      this.status = e instanceof Deadline ? 'timedOut' : 'failed';
    }
  }
  outputPath(...parts: string[]) {
    return parts.length ? inside(this.outputDir, ...parts) : this.outputDir;
  }
  async attach(name: string, data: { path?: string; body?: string | Buffer; contentType?: string }) {
    const path = this.outputPath('attachments', `${this.attachments.length}-${name.replace(/\W/g, '-')}`);
    if (data.path) {
      await copyFile(data.path, path);
    } else if (data.body !== undefined) {
      await writeFile(path, data.body);
      const contentType =
        data.contentType ?? (typeof data.body === 'string' ? 'text/plain' : 'application/octet-stream');
      this.attachments.push({ name, body: Buffer.from(data.body), contentType });
      return;
    } else {
      throw Error('Attachment requires path or body');
    }
    this.attachments.push({ name, path, contentType: data.contentType ?? 'application/octet-stream' });
  }
}
export const active = new AsyncLocalStorage<ActiveTest>();
const stepContext = new AsyncLocalStorage<number>();
let sequence = 0;
export async function step<T>(title: string, category: string, fn: () => Promise<T>) {
  const id = ++sequence;
  const slot = info().parallelIndex;
  const data = { id, slot, title, category, parent: stepContext.getStore() };
  parentPort?.postMessage({ event: { ...data, kind: 'begin', time: Date.now() } });
  let error;
  try {
    return await stepContext.run(id, fn);
  } catch (e) {
    if (!(e instanceof Skip || e instanceof StepSkip)) {
      error = { message: errorOf(e).message, stack: errorOf(e).stack };
    }
    throw e;
  } finally {
    parentPort?.postMessage({ event: { ...data, kind: 'end', time: Date.now(), error } });
  }
}
export function info() {
  const value = active.getStore();
  if (!value) {
    throw Error('No active test');
  }
  return value;
}
export class Suite {
  location = { line: 0, column: 0 };
  conditions: { predicate: Body; apply: () => void }[] = [];
  title = '';
  tags: string[] = [];
  annotations: Values[] = [];
  settings: Partial<Settings> = {};
  use: Use = {};
  only = false;
  skip = false;
  fail = false;
  slow = false;
  beforeAll: Body[] = [];
  afterAll: Body[] = [];
  beforeEach: Body[] = [];
  afterEach: Body[] = [];
}
export type Definitions = Map<string, unknown[]>;
export type Spec = {
  title: string;
  line: number;
  column: number;
  body: Body;
  suites: Suite[];
  definitions: Definitions;
};
function metadata(details: unknown) {
  if (!details || typeof details !== 'object') {
    return { tags: [], annotations: [] };
  }
  const { tag, annotation }: Values = Object.fromEntries(Object.entries(details));
  return {
    tags: [tag].flat().filter((x): x is string => typeof x === 'string'),
    annotations: [annotation].flat().filter((x): x is Values => !!x && typeof x === 'object'),
  };
}
function layers(base: Definitions, extra: Definitions) {
  const map = new Map(base);
  for (const [key, defs] of extra) {
    map.set(key, [...(map.get(key) ?? []), ...defs]);
  }
  return map;
}
function location() {
  const match = new Error().stack
    ?.split('\n')
    .find((l) => l.includes('.spec.') || l.includes('.test.'))
    ?.match(/:(\d+):(\d+)\)?$/);
  return { line: Number(match?.[1] ?? 1), column: Number(match?.[2] ?? 1) };
}
export const collection = new AsyncLocalStorage<{ suites: Suite[]; specs: Spec[] }>();
function catalog() {
  const state = collection.getStore();
  if (!state) {
    throw Error('Declaration outside spec');
  }
  return state;
}
function suite() {
  return catalog().suites[catalog().suites.length - 1];
}
function describeAs(flags: Partial<Suite>) {
  return (name: string | (() => void), details?: Values | (() => void), callback?: () => void) => {
    const { suites } = catalog();
    const fn = typeof details === 'function' ? details : callback;
    suites.push(
      Object.assign(new Suite(), flags, {
        settings: { ...flags.settings },
        location: location(),
        ...metadata(details),
        title: typeof name === 'string' ? name : '',
      }),
    );
    try {
      if (typeof name === 'function') {
        name();
      } else {
        fn?.();
      }
    } finally {
      suites.pop();
    }
  };
}
function mode(mode: Settings['mode']) {
  const settings = { mode };
  return Object.assign(describeAs({ settings }), {
    only: describeAs({ settings, only: true }),
    skip: describeAs({ settings, skip: true }),
  });
}
const describe = Object.assign(describeAs({}), {
  only: describeAs({ only: true }),
  skip: describeAs({ skip: true }),
  fixme: describeAs({ skip: true }),
  serial: mode('serial'),
  parallel: mode('parallel'),
  configure: (options: Partial<Settings>) => Object.assign(suite().settings, options),
});
function hook(kind: 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll') {
  return (name: string | Body, fn?: Body) => {
    const body = typeof name === 'string' ? fn : name;
    if (!body) {
      throw Error('Missing hook');
    }
    suite()[kind].push(body);
  };
}
function define(definitions: Definitions) {
  function declare(flags: Partial<Suite>) {
    return (title: string, details: Values | Body, callback?: Body) => {
      const body = typeof details === 'function' ? details : callback;
      if (!body) {
        throw Error('Missing test body');
      }
      const state = catalog();
      state.specs.push({
        title,
        ...location(),
        body,
        definitions,
        suites: [...state.suites, Object.assign(new Suite(), flags, metadata(details))],
      });
    };
  }
  function modifier(kind: 'skip' | 'fail' | 'slow') {
    function apply(
      condition: boolean | string | Body = true,
      reason?: string | Body | Values,
      callback?: Body,
    ): void {
      if (typeof condition === 'function') {
        suite().conditions.push({ predicate: condition, apply: () => apply(true, reason) });
        return;
      }
      if (typeof condition === 'string' && !active.getStore()) {
        const details = typeof reason === 'string' ? {} : (reason ?? {});
        declare({ [kind]: true })(condition, details, callback ?? (() => {}));
        return;
      }
      if (!condition) {
        return;
      }
      const current = active.getStore();
      if (!current) {
        suite()[kind] = true;
        return;
      }
      current[kind](true, String(reason ?? 'Skipped'));
    }
    return apply;
  }
  return Object.assign(declare({}), {
    definitions,
    describe,
    only: declare({ only: true }),
    skip: modifier('skip'),
    fixme: modifier('skip'),
    fail: Object.assign(modifier('fail'), { only: declare({ fail: true, only: true }) }),
    slow: modifier('slow'),
    info,
    get expect() {
      return expect;
    },
    setTimeout(ms: number) {
      if (active.getStore()) {
        info().setTimeout(ms);
      } else {
        suite().settings.timeout = ms;
      }
    },
    use(options: Use) {
      Object.assign(suite().use, options);
    },
    beforeEach: hook('beforeEach'),
    afterEach: hook('afterEach'),
    beforeAll: hook('beforeAll'),
    afterAll: hook('afterAll'),
    extend: (extra: Values) =>
      define(layers(definitions, new Map(Object.entries(extra).map(([k, v]) => [k, [v]])))),
    step: Object.assign(
      async <T>(title: string, fn: (step: Pick<ActiveTest, 'skip' | 'attach'>) => Promise<T>) => {
        try {
          return await step(title, 'test.step', () =>
            fn({
              skip: (condition = true) => {
                if (condition) {
                  throw new StepSkip();
                }
              },
              attach: info().attach.bind(info()),
            }),
          );
        } catch (e) {
          if (e instanceof StepSkip) {
            return;
          }
          if (e instanceof Skip || e instanceof Deadline) {
            throw e;
          }
          throw Error(`${title}: ${errorOf(e).message}`, { cause: e });
        }
      },
      { skip: async () => {} },
    ),
  });
}
export const test = define(new Map());
export function mergeTests(...tests: { definitions: Definitions }[]) {
  return define(tests.reduce<Definitions>((defs, t) => layers(defs, t.definitions), new Map()));
}
