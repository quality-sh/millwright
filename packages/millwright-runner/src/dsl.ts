import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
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
  trace?: string;
  screenshot?: string;
}
export type Status = 'passed' | 'failed' | 'timedOut' | 'skipped';
export type Attachment = { name: string; path: string; contentType: string };
export type Identity = {
  file: string;
  title: string;
  workerIndex: number;
  parallelIndex: number;
  retry: number;
  outputDir: string;
};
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
  mkdirSync(dirname(path), { recursive: true });
  return path;
}
export class ActiveTest {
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
    const outputDir = dirname(dirname(id.outputDir));
    this.config = { projects: [{ outputDir }] };
    mkdirSync(id.outputDir, { recursive: true, mode: 0o700 });
  }
  setTimeout(ms: number) {
    clearTimeout(this.timer);
    this.timeout = ms;
    if (ms > 0) {
      this.timer = setTimeout(
        () => this.deadline.reject(new Deadline(`Test timeout of ${ms}ms exceeded`)),
        ms + this.started - Date.now(),
      );
    }
  }
  record(e: unknown) {
    if (e instanceof Skip && !this.errors.length) {
      this.status = 'skipped';
      return;
    }
    this.errors.push(errorOf(e));
    if (this.status !== 'timedOut') {
      this.status = e instanceof Deadline ? 'timedOut' : 'failed';
    }
  }
  outputPath(...parts: string[]) {
    return inside(this.outputDir, ...parts);
  }
  async attach(name: string, data: { path?: string; body?: string | Buffer; contentType?: string }) {
    const path = this.outputPath('attachments', `${this.attachments.length}-${name.replace(/\W/g, '-')}`);
    if (data.path) {
      copyFileSync(data.path, path);
    } else if (data.body !== undefined) {
      writeFileSync(path, data.body);
    } else {
      throw Error('Attachment requires path or body');
    }
    this.attachments.push({ name, path, contentType: data.contentType ?? 'application/octet-stream' });
  }
}
export const active = new AsyncLocalStorage<ActiveTest>();
export function info() {
  const value = active.getStore();
  if (!value) {
    throw Error('No active test');
  }
  return value;
}
export class Suite {
  conditions: { predicate: Body; apply: () => void }[] = [];
  title = '';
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
export type Spec = { title: string; body: Body; suites: Suite[]; definitions: Values };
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
  return Object.assign(describeAs({ settings }), { only: describeAs({ settings, only: true }) });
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
function define(definitions: Values) {
  function declare(flags: Partial<Suite>) {
    return (title: string, details: Values | Body, callback?: Body) => {
      const body = typeof details === 'function' ? details : callback;
      if (!body) {
        throw Error('Missing test body');
      }
      const state = catalog();
      state.specs.push({
        title,
        body,
        definitions,
        suites: [...state.suites, Object.assign(new Suite(), flags)],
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
      if (typeof condition === 'string' && callback) {
        declare({ [kind]: true })(condition, callback);
        return;
      }
      if (typeof condition === 'string' && typeof reason === 'function') {
        declare({ [kind]: true })(condition, reason);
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
      if (kind === 'skip') {
        throw new Skip(String(reason ?? 'Skipped'));
      }
      if (kind === 'fail') {
        current.expectedStatus = 'failed';
      } else {
        current.setTimeout(current.timeout * 3);
      }
    }
    return apply;
  }
  return Object.assign(declare({}), {
    definitions,
    describe,
    only: declare({ only: true }),
    skip: modifier('skip'),
    fixme: modifier('skip'),
    fail: modifier('fail'),
    slow: modifier('slow'),
    info,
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
    extend: (extra: Values) => define({ ...definitions, ...extra }),
    step: Object.assign(
      async <T>(title: string, fn: () => Promise<T>) => {
        try {
          return await fn();
        } catch (e) {
          throw Error(`${title}: ${errorOf(e).message}`, { cause: e });
        }
      },
      { skip: async () => {} },
    ),
  });
}
export const test = define({});
export function mergeTests(...tests: { definitions: Values }[]) {
  return define(tests.reduce<Values>((defs, t) => ({ ...defs, ...t.definitions }), {}));
}
