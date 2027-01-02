import type { Plan } from './plan.ts';
import type { AriaInlineUpdate } from './aria-patch.ts';
import { fileURLToPath } from 'node:url';
import { getCallSites, inspect } from 'node:util';
import { SnapshotNames, snapshotArgs, safeName, shortTitle, extensions, type SnapshotKind, type SnapshotOption } from './artifact-names.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { parentPort } from 'node:worker_threads';
import { mkdirSync, lstatSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { expect } from './expect.ts';
import { dirname, extname, resolve, sep, parse, relative, isAbsolute, join } from 'node:path';
import type { BrowserContextOptions, LaunchOptions } from 'playwright-core';

export type Values = Record<string, unknown>;
export type Body = (args: Values, info: ActiveTest) => unknown;
export type Settings = {
  mode: 'default' | 'serial' | 'parallel';
  retries: number | { count: number; condition?: RegExp }[];
  timeout: number;
};
export interface Use extends BrowserContextOptions, Values {
  launchOptions?: LaunchOptions;
  contextOptions?: BrowserContextOptions;
  trace?: string | { mode: string; attachments?: boolean };
  actionTimeout?: number;
  navigationTimeout?: number;
  channel?: string;
  headless?: boolean;
  configDir?: string;
  exposeClock?: boolean;
  screenshot?: string | { mode: string; fullPage?: boolean };
  video?: string | { mode: string; size?: { width: number; height: number } };
}
export type Status = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
export type Attachment = { name: string; path?: string; body?: Uint8Array; contentType: string };
export type Identity = {
  reportSteps?: boolean;
  reportTitles?: boolean;
  attemptId: number;
  testId: string;
  titlePath: string[];
  tags: string[];
  annotations: Values[];
  project: Plan['projects'][number] & { use?: Use };
  line: number;
  column: number;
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
export class HookFailure extends Error {}
class Interrupted extends Error {}
export type TestInfoError = {
  message?: string;
  stack?: string;
  value?: string;
  cause?: TestInfoError;
};
export function toTestInfoError(e: unknown, depth = 0): TestInfoError {
  if (e instanceof Deadline) {
    return { message: e.message, stack: e.stack };
  }
  if (e instanceof Error) {
    const prefix = e.name && !/^(?:\w+Error|Error): /.test(e.message) ? `${e.name}: ` : '';
    const cause = depth < 8 && e.cause !== undefined ? toTestInfoError(e.cause, depth + 1) : undefined;
    return cause ? { message: prefix + e.message, stack: e.stack, cause } : { message: prefix + e.message, stack: e.stack };
  }
  return { value: inspect(e) };
}
function flattenErrors(e: unknown, out: TestInfoError[], seen = new Set<unknown>()) {
  if (e && typeof e === 'object') {
    if (seen.has(e)) return;
    seen.add(e);
  }
  out.push(toTestInfoError(e));
  if (e && typeof e === 'object' && 'errors' in e) {
    const nested: unknown = Reflect.get(e, 'errors');
    if (Array.isArray(nested)) {
      for (const sub of nested) flattenErrors(sub, out, seen);
    }
  }
}
export class Deadline extends Error {
  readonly limit: number;
  constructor(message: string, limit: number) {
    super(message);
    this.limit = limit;
  }
}
export class TimeBudget {
  private elapsed = 0;
  private expired = false;
  private rearm?: () => void;
  private pending?: PromiseWithResolvers<never>;
  private timer?: NodeJS.Timeout;
  private start?: number;
  private limit: number;
  constructor(timeout: number) {
    this.limit = timeout;
  }
  get exhausted() {
    return this.expired || (this.limit > 0 && this.elapsed >= this.limit);
  }
  get duration() {
    return this.elapsed + (this.start === undefined ? 0 : performance.now() - this.start);
  }
  get remaining() {
    return this.limit ? Math.max(1, Math.ceil(this.limit - this.duration)) : 0;
  }
  interrupt(error: unknown) {
    if (!this.pending) return false;
    this.pending.reject(error);
    return true;
  }
  get deadline() {
    return this.pending?.promise;
  }
  slow() {
    this.setTimeout(this.limit * 3);
  }
  setTimeout(ms: number) {
    this.limit = ms;
    this.rearm?.();
  }
  pause() {
    if (this.start === undefined) return;
    clearTimeout(this.timer);
    this.elapsed += performance.now() - this.start;
    this.start = undefined;
  }
  resume() {
    if (this.start !== undefined || !this.rearm) return;
    this.start = performance.now();
    this.rearm();
  }
  async run<T>(task: () => Promise<T>, describe: (ms: number) => string, site?: ReturnType<typeof caller>) {
    const timeout = Promise.withResolvers<never>();
    this.pending = timeout;
    this.rearm = () => {
      clearTimeout(this.timer);
      if (!this.limit || this.start === undefined) return;
      this.timer = setTimeout(() => {
        this.expired = true;
        const error = new Deadline(describe(this.limit), this.limit);
        if (site) error.stack = `${error}\n    at ${site.file}:${site.line}:${site.column}`;
        timeout.reject(error);
      }, this.remaining);
    };
    this.resume();
    try {
      return await Promise.race([task(), timeout.promise]);
    } finally {
      this.pause();
      this.rearm = undefined;
      this.pending = undefined;
    }
  }
}
export function errorOf(e: unknown) {
  return e instanceof Error ? e : new Error(String(e));
}
export function workerExit(code: number | string) {
  const error = Error(`worker process exited unexpectedly (code=${code}, signal=null)`);
  error.stack = error.toString();
  return error;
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
export interface ActiveTest extends Identity {}
export class ActiveTest {
  private readonly entryFile: string;
  createdOutput = false;
  env: NodeJS.ProcessEnv;
  scratch: string;
  _tracing = { artifactsDir: () => this.scratch };
  traceEvents?: Values[];
  get duration() {
    return Date.now() - this.started;
  }
  get error() {
    return this.errors[0];
  }
  snapshotSuffix: string = process.platform;
  get snapshotDir() {
    return resolve(this.project.snapshotDir, relative(this.project.testDir, this.entryFile) + '-snapshots');
  }
  private snapshots = new SnapshotNames();
  private ariaSnapshots = new SnapshotNames();
  snapshotPath(...args: (string | SnapshotOption)[]) {
    const { kind, name } = snapshotArgs(args);
    return this.resolveSnapshot(kind, name, false).path;
  }
  resolveSnapshot(kind: SnapshotKind, name?: string | string[], consume = true, extension = extensions[kind]) {
    const title = this.titlePath.slice(2).join(' ');
    const names = kind === 'aria' ? this.ariaSnapshots : this.snapshots;
    const { arg, ext, relativeOutput } = names.resolve(kind, title, name, consume, extension);
    const { snapshotDir, testDir, screenshotTemplate, ariaTemplate, snapshotPathTemplate } = this.project;
    const template = {aria: ariaTemplate, screenshot: screenshotTemplate, snapshot: undefined}[kind] || snapshotPathTemplate;
    const projectName = safeName(this.project.name);
    if (!template) {
      const suffix = kind === 'aria' ? '' : [projectName, this.snapshotSuffix].filter(Boolean).map(x => '-' + x).join('');
      return { relativeOutput, path: inside(this.snapshotDir, arg + suffix + ext) };
    }
    const testFilePath = relative(testDir, this.entryFile),
      file = parse(testFilePath);
    const tokens: Record<string, string> = {
      snapshotDir,
      testDir,
      testFilePath,
      testFileDir: file.dir,
      testFileName: file.base,
      testFileBaseName: file.name,
      arg,
      ext,
      projectName,
      platform: process.platform,
      snapshotSuffix: this.snapshotSuffix,
      testName: safeName(shortTitle(title)),
    };
    const path = template.replace(/\{([^a-zA-Z]?)(\w+)\}/g, (_, prefix: string, key: string) =>
      tokens[key] ? prefix + tokens[key] : '',
    );
    const target = resolve(this.config.configDir, path);
    checkPath(target);
    return { path: target, relativeOutput };
  }
  markSkipped(reason?: string): never {
    this.expectedStatus = 'skipped';
    throw new Skip(reason);
  }
  skip(condition = true, reason?: string) {
    if (condition) {
      this.annotations.push({ type: 'skip', description: reason, location: caller() });
      this.markSkipped(reason);
    }
  }
  fixme(condition = true, reason?: string) {
    if (condition) {
      this.annotations.push({ type: 'fixme', description: reason, location: caller() });
      this.markSkipped(reason);
    }
  }
  slowed = false;
  slow(condition = true) {
    if (condition && !this.slowed) {
      this.slowed = true;
      const budget = this.separate ?? this.teardown;
      if (budget) budget.slow();
      else this.setTimeout(this.timeout * 3);
    }
  }
  fail(condition = true) {
    if (condition && this.expectedStatus !== 'skipped') {
      this.expectedStatus = 'failed';
    }
  }
  status: Status = 'passed';
  expectedStatus: Status = 'passed';
  noRetry = false;
  timedOut = false;
  interrupted = false;
  bodyEnded = false;
  mustRestart = false;
  ariaUpdates: AriaInlineUpdate[] = [];
  errors: TestInfoError[] = [];
  attachments: Attachment[] = [];
  contextTimeouts?: { action: number; navigation: number };
  timeout = 0;
  started = Date.now();
  timer?: NodeJS.Timeout;
  fixture?: string;
  hook?: { kind: 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach'; location: ReturnType<typeof caller>; modifier?: Modifier };
  budgetStart = performance.now();
  testDuration = 0;
  finishBody() {
    this.bodyEnded = true;
    this.clearTimer();
    this.testDuration = performance.now() - this.budgetStart;
  }
  timeoutMessage(timeout = this.timeout) {
    if (this.hook?.modifier) return `"${this.hook.modifier}" modifier timeout of ${timeout}ms exceeded.`;
    if (this.hook?.kind.endsWith('All')) return `"${this.hook.kind}" hook timeout of ${timeout}ms exceeded.`;
    const reason = this.fixture ? ` while setting up "${this.fixture}"` : '';
    const hook = this.hook ? ` while running "${this.hook.kind}" hook` : '';
    return `Test timeout of ${timeout}ms exceeded${hook || reason}.`;
  }
  teardown?: TimeBudget;
  beginTeardown() {
    const limit = this.project.timeout;
    return this.teardown = new TimeBudget(limit && this.timeout ? Math.max(limit, this.timeout) : 0);
  }
  deadline = Promise.withResolvers<never>();
  private separate?: TimeBudget;
  private beforeInterrupt?: PromiseWithResolvers<never>;
  get setupDeadline() {
    return (this.separate ?? this.teardown)?.deadline ?? (this.beforeInterrupt ?? this.deadline).promise;
  }
  bodyExpired = false;
  async beforeEach<T>(run: () => Promise<T>) {
    this.beforeInterrupt = Promise.withResolvers<never>();
    try {
      return await Promise.race([run(), this.deadline.promise, this.beforeInterrupt.promise]);
    } finally {
      this.beforeInterrupt = undefined;
    }
  }
  interrupt(error: unknown) {
    if (!(this.separate ?? this.teardown)?.interrupt(error)) (this.beforeInterrupt ?? this.deadline).reject(error);
  }
  stop() {
    this.interrupted = true;
    if (this.status === 'passed') this.status = 'interrupted';
    this.interrupt(new Interrupted('Test was interrupted.'));
  }
  get remaining() {
    const budget = this.separate ?? this.teardown;
    if (budget) return budget.remaining;
    return this.timeout ? Math.max(1, Math.ceil(this.timeout + this.budgetStart - performance.now())) : 0;
  }
  private async finishHook<T>(task: Promise<T>, cleanup: () => Promise<Error | undefined>) {
    const [outcome] = await Promise.allSettled([task]);
    this.separate = undefined;
    if (outcome.status === 'rejected') this.record(outcome.reason);
    const failure = await cleanup();
    if (outcome.status === 'rejected') {
      if (outcome.reason instanceof Skip && !failure) throw outcome.reason;
      throw new HookFailure(errorOf(outcome.reason).message);
    }
    if (failure) throw new HookFailure(failure.message);
    return outcome.value;
  }
  async independent<T>(fn: () => Promise<T>, timeout: number | TimeBudget, cleanup?: () => Promise<Error | undefined>) {
    const start = performance.now(), running = !!this.timer;
    const outer = this.separate;
    const paused = outer ?? this.teardown;
    this.clearTimer();
    paused?.pause();
    this.separate = typeof timeout === 'number' ? new TimeBudget(timeout) : timeout;
    try {
      const task = this.separate.run(fn, ms => this.timeoutMessage(ms), this.hook?.location);
      return await (cleanup ? this.finishHook(task, cleanup) : task);
    } finally {
      this.separate = outer;
      paused?.resume();
      if (!paused) this.budgetStart += performance.now() - start;
      if (running) this.setTimeout(this.timeout);
    }
  }
  config: Omit<Plan, 'groups'>;
  constructor(id: Identity, plan: Plan, env: NodeJS.ProcessEnv, scratch: string, entry = id.file) {
    this.entryFile = entry;
    this.env = env;
    this.scratch = scratch;
    Object.assign(this, id);
    this.config = plan;
    const basePush = Array.prototype.push;
    Object.defineProperty(this.attachments, 'push', {
      enumerable: false,
      configurable: true,
      writable: true,
      value: (...items: Attachment[]) => {
        const len = basePush.apply(this.attachments, items);
        const frame = stepContext.getStore();
        for (let i = 0; i < items.length; i++) {
          const idx = len - items.length + i;
          const item = items[i];
          if (frame) {
            frame.attachment = idx;
            (frame.attachments ??= []).push(idx);
          }
          parentPort?.postMessage({ event: { kind: 'attachment', attemptId: this.attemptId, index: idx, attachment: item } });
        }
        return len;
      },
    });
  }
  clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  setTimeout(ms: number) {
    const budget = this.separate ?? this.teardown;
    if (budget) return budget.setTimeout(ms);
    this.clearTimer();
    this.timeout = ms;
    if (ms > 0) {
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          this.bodyExpired = true;
          const error = new Deadline(this.timeoutMessage(), this.timeout);
          const site = this.hook?.location;
          if (site) error.stack = `${error}\n    at ${site.file}:${site.line}:${site.column}`;
          (this.beforeInterrupt ?? this.deadline).reject(error);
        },
        this.remaining,
      );
    }
  }
  // @provenance rule: rule_mw_after_each_skip
  record(e: unknown) {
    if (e instanceof HookFailure || e instanceof Interrupted) return;
    if (e instanceof Skip) {
      if (this.status === 'passed') this.status = 'skipped';
      this.expectedStatus = 'skipped';
      return;
    }
    applyBoxedStack(e, stepContext.getStore());
    for (let frame = stepContext.getStore(); frame; frame = frame.parent) frame.error ??= e;
    if (e instanceof Deadline) this.timedOut = true;
    flattenErrors(e, this.errors);
    if (this.status === 'passed' || this.status === 'skipped') {
      this.status = e instanceof Deadline ? 'timedOut' : 'failed';
    }
  }
  outputPath(...parts: string[]) {
    const joined = join(...parts);
    const path = resolve(this.outputDir, joined);
    if (path === this.outputDir) {
      checkPath(path);
      return path;
    }
    if (!path.startsWith(this.outputDir + sep))
      throw Error(`The outputPath is not allowed outside of the parent directory. Please fix the defined path.\n\n\toutputPath: ${joined}`);
    return inside(this.outputDir, joined);
  }
  private copies = 0;
  addAttachment(item: Attachment) {
    this.attachments.push(item);
  }
  async attach(name: string, data?: { path?: string; body?: string | Buffer; contentType?: string }) {
    if (typeof name !== 'string') throw Error('"name" should be string.');
    return step(`Attach "${name}"`, 'test.attach', () => this.store(name, data), tracking() ? caller() : undefined);
  }
  async attachDirect(name: string, data?: { path?: string; body?: string | Buffer; contentType?: string }) {
    if (typeof name !== 'string') throw Error('"name" should be string.');
    await this.store(name, data);
  }
  private async storePath(name: string, srcPath: string, contentType?: string) {
    const slug = safeName(name).slice(0, 40);
    const path = this.outputPath('attachments', `${slug}-${this.copies++}${extname(srcPath)}`);
    await copyFile(srcPath, path);
    this.addAttachment({ name, path, contentType: contentType ?? attachmentMime(srcPath) });
  }
  private storeBody(name: string, body: string | Buffer, contentType?: string) {
    const type = typeof body === 'string' ? 'text/plain' : 'application/octet-stream';
    this.addAttachment({
      name,
      body: typeof body === 'string' ? Buffer.from(body) : body,
      contentType: contentType ?? type,
    });
  }
  private async store(name: string, data?: { path?: string; body?: string | Buffer; contentType?: string }) {
    const hasPath = data?.path !== undefined;
    const hasBody = data?.body !== undefined;
    if (hasPath && hasBody) throw Error('Exactly one of "path" and "body" must be specified');
    if (hasPath) return this.storePath(name, data!.path!, data?.contentType);
    if (hasBody) return this.storeBody(name, data!.body!, data?.contentType);
    this.addAttachment({ name, contentType: data?.contentType ?? 'text/plain' });
  }
}
const mimeTypes: Record<string, string> = {
  '.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.zip': 'application/zip',
  '.webm': 'video/webm', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};
function attachmentMime(filePath: string) {
  return mimeTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}
export const active = new AsyncLocalStorage<ActiveTest>();
type Frame = {
  id: number;
  titles: string[];
  parent?: Frame;
  error?: unknown;
  attachment?: number;
  attachments?: number[];
  boxedStack?: string[];
};
export const stepContext = new AsyncLocalStorage<Frame>();
export const suppressSteps = new AsyncLocalStorage<boolean>();
export function tracking(owner = active.getStore()) { return !!(owner?.traceEvents || owner?.reportSteps); }
export const fixtureLocations = new WeakMap<unknown[], ReturnType<typeof caller>[]>();
export type FixtureBox = boolean | 'self';
export type FixtureFlags = {
  scope?: string;
  auto?: boolean | 'all-hooks-included';
  option?: boolean;
  timeout?: number;
  title?: string;
  box?: FixtureBox;
};
export function tuple(value: unknown): value is [unknown, FixtureFlags] {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const settings = value[1];
  return settings !== null && typeof settings === 'object';
}
function registeredValue(value: unknown) {
  if (!tuple(value)) return value;
  const flags: FixtureFlags = {};
  for (const key of ['auto', 'scope', 'option', 'timeout', 'title', 'box'] as const) {
    const setting = value[1][key];
    if (setting !== undefined) Reflect.set(flags, key, setting);
  }
  return [value[0], flags];
}
type FixtureLayer = { source: Values; site?: ReturnType<typeof caller>; nested?: boolean };
const fixtureLayers = new WeakMap<object, FixtureLayer[]>();
function extend(layers: FixtureLayer[], extra: Values) {
  if (fixtureLayers.has(extra))
    throw Error('test.extend() accepts fixtures object, not a test object.\nDid you mean to call mergeTests()?');
  return define([...layers, {source: extra, site: collection.getStore() && caller()}]);
}
function stepLocation(category: string) {
  return tracking() && ['test.step', 'expect'].includes(category) ? caller() : undefined;
}
export type Hook = {
  body: Body;
  title: string;
  location: ReturnType<typeof caller>;
  modifier?: { type: Modifier; apply: () => void };
};
export function caller() {
  for (const site of getCallSites()) {
    const name = site.scriptName;
    const file = name.startsWith('file:///') ? fileURLToPath(name) : name;
    if (isAbsolute(file) && !file.startsWith(import.meta.dirname + sep))
      return { file, line: site.lineNumber, column: site.columnNumber };
  }
  return { file: active.getStore()?.file ?? catalog().file, line: 1, column: 1 };
}
let sequence = 0;
export function step<T>(title: string, category: string, fn: () => T, at?: ReturnType<typeof caller>, boxedStack?: string[]): T;
export function step(
  title: string,
  category: string,
  fn: () => unknown,
  at?: ReturnType<typeof caller>,
  boxedStack?: string[],
) {
  const owner = active.getStore();
  if (!owner || suppressSteps.getStore() || (!tracking(owner) && category !== 'test.step')) return fn();
  return recordedStep(owner, title, category, fn, at, boxedStack);
}
function shouldEmitStep(owner: ActiveTest, category: string): boolean {
  if (category === 'attach') return false;
  return !!(owner.reportSteps || (category === 'test.step' && owner.reportTitles));
}
function recordedStep(
  owner: ActiveTest,
  title: string,
  category: string,
  fn: () => unknown,
  at?: ReturnType<typeof caller>,
  boxedStack?: string[],
) {
  const id = ++sequence;
  const { attemptId, traceEvents } = owner;
  const outer = stepContext.getStore();
  const titles = [...(outer?.titles ?? []), title];
  const emit = shouldEmitStep(owner, category);
  const location = at ?? stepLocation(category);
  const data = { id, attemptId, title, category, parent: outer?.id, location };
  const callId = `step@${id}`;
  traceEvents?.push({
    type: 'before',
    callId,
    stepId: callId,
    parentId: outer && `step@${outer.id}`,
    title,
    class: 'Test',
    method: category,
    params: {},
    stack: location ? [location] : [],
    startTime: Math.floor(performance.now() * 1e3) / 1e3,
  });
  if (emit) parentPort?.postMessage({ event: { ...data, kind: 'begin', time: Date.now() } });
  const frame: Frame = { id, titles, parent: outer, boxedStack };
  function end(e?: unknown) {
    const error = formatStepError(e ?? frame.error, frame);
    const annotations = e instanceof StepSkip ? [{ type: 'skip', description: e.message || undefined }] : [];
    traceEvents?.push({
      type: 'after',
      callId,
      error,
      annotations,
      endTime: performance.now(),
      attachment: category === 'test.attach' ? frame.attachment : undefined,
    });
    if (emit) parentPort?.postMessage({ event: { ...data, kind: 'end', time: Date.now(), error, annotations, attachmentIndices: frame.attachments ?? [] } });
  }
  return runStep(frame, fn, end);
}
function runStep(frame: Frame, fn: () => unknown, end: (e?: unknown) => void) {
  try {
    const value = stepContext.run(frame, fn);
    if (value instanceof Promise)
      return value.then(
        (result) => {
          end();
          return result;
        },
        (e) => {
          end(e);
          throw e;
        },
      );
    else end();
    return value;
  } catch (e) {
    end(e);
    throw e;
  }
}
export function info() {
  const value = active.getStore();
  if (!value) {
    throw Error('test.info() can only be called while test is running');
  }
  return value;
}
export class Suite {
  location = { file: '', line: 0, column: 0 };
  conditions: Hook[] = [];
  title = '';
  tags: string[] = [];
  annotations: Values[] = [];
  settings: Partial<Settings> = {};
  useLayers: FixtureLayer[] = [];
  only = false;
  skip = false;
  fail = false;
  slow = false;
  hooks: Hook[] = [];
  beforeAll: Hook[] = [];
  afterAll: Hook[] = [];
  beforeEach: Hook[] = [];
  afterEach: Hook[] = [];
}
export type Definitions = Map<string, unknown[]>;
export type Spec = {
  title: string;
  location: ReturnType<typeof caller>;
  body: Body;
  suites: Suite[];
  definitions: Definitions;
  register: (validate?: (layers: FixtureList) => void) => void;
  overrides?: Definitions;
};
export type FixtureList = Iterable<{ name: string; value: unknown; site?: ReturnType<typeof caller>; nested?: boolean }>;
function readLayers(layers: FixtureLayer[], definitions: Definitions, validate?: (layers: FixtureList) => void) {
  function* registrations() {
    for (const {source, site, nested} of layers) {
      for (const [name, definition] of Object.entries(source)) {
        const value = registeredValue(definition);
        const stack = definitions.get(name) ?? [];
        if (site) {
          const locations = fixtureLocations.get(stack) ?? [];
          locations[stack.length] = site;
          fixtureLocations.set(stack, locations);
        }
        stack.push(value);
        definitions.set(name, stack);
        yield {name, value, site, nested};
      }
      for (const def of Object.values(source)) if (tuple(def)) Reflect.get(def[1], 'option');
    }
  }
  if (validate) validate(registrations());
  else for (const layer of registrations()) void layer;
}
export function overridesFor(spec: Spec, validate?: (layers: FixtureList) => void, signature?: (fn: Body, site?: ReturnType<typeof caller>) => void) {
  if (spec.overrides) return spec.overrides;
  spec.register(validate);
  const overrides: Definitions = new Map();
  for (const suite of spec.suites) {
    if (suite.useLayers.length) {
      const local: Definitions = new Map();
      readLayers(suite.useLayers, local, validate);
      for (const [name, stack] of local) overrides.set(name, stack);
    }
    if (signature) {
      for (const hook of suite.hooks) signature(hook.body, hook.location);
      for (const hook of suite.conditions) signature(hook.body, hook.location);
    }
  }
  return spec.overrides = overrides;
}
export function validateTag(tag: string) {
  if (!tag.startsWith('@')) {
    throw Error("Tag must start with '@'");
  }
}
function metadata(details: unknown) {
  if (!details || typeof details !== 'object') {
    return { tags: [], annotations: [] };
  }
  const { tag, annotation }: Values = Object.fromEntries(Object.entries(details));
  const tags = [tag].flat().filter((x): x is string => typeof x === 'string');
  for (const t of tags) validateTag(t);
  return {
    tags,
    annotations: [annotation].flat().filter((x): x is Values => !!x && typeof x === 'object'),
  };
}
function definitionsFor(layers: FixtureLayer[]) {
  const definitions: Definitions = new Map();
  let registered = false;
  function register(validate?: (layers: FixtureList) => void) {
    if (registered) return;
    readLayers(layers, definitions, validate);
    registered = true;
  }
  return { definitions, register };
}
export const collection = new AsyncLocalStorage<{
  file: string;
  suites: Suite[];
  specs: Spec[];
  asyncDescribes: Promise<unknown>[];
}>();
const describeScope = new AsyncLocalStorage<{ finished: boolean }>();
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
function annotated(flags: Partial<Suite>, details: unknown, type?: string) {
  const data = metadata(details);
  const location = caller();
  data.annotations = data.annotations.map(a => ({ ...a, location }));
  if (flags.skip) type ??= 'skip';
  if (flags.fail) type ??= 'fail';
  if (type) data.annotations.push({ type, location });
  return { ...data, location };
}
function describeAs(flags: Partial<Suite>, type?: string) {
  return (name: string | (() => unknown), details?: Values | (() => unknown), callback?: () => unknown) => {
    const state = catalog();
    const { suites } = state;
    if (flags.settings?.mode === 'parallel' && suites.some(s => s.settings.mode === 'serial')) {
      throw Error('describe.parallel cannot be nested inside describe.serial');
    }
    const fn = typeof details === 'function' ? details : callback;
    suites.push(
      Object.assign(new Suite(), flags, {
        settings: { ...flags.settings },
        ...annotated(flags, details, type),
        title: typeof name === 'string' ? name : '',
      }),
    );
    const scope = { finished: false };
    try {
      const res = describeScope.run(scope, () => (typeof name === 'function' ? name() : fn?.()));
      if (res instanceof Promise) {
        res.catch(() => {});
        state.asyncDescribes.push(res);
      }
    } finally {
      scope.finished = true;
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
  fixme: describeAs({ skip: true }, 'fixme'),
  serial: mode('serial'),
  parallel: mode('parallel'),
  configure: (options: Partial<Settings>) => Object.assign(suite().settings, options),
});
function hook(kind: 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll') {
  return (name: string | Body, fn?: Body) => {
    if (!collection.getStore()) throw Error(`Playwright Test did not expect test.${kind}() to be called here`);
    const body = typeof name === 'string' ? fn : name;
    if (!body) {
      throw Error('Missing hook');
    }
    const entry = { body, title: typeof name === 'string' ? name : `${kind} hook`, location: caller() };
    suite()[kind].push(entry);
    suite().hooks.push(entry);
  };
}
type Modifier = 'skip' | 'fixme' | 'slow' | 'fail';
function validateRuntimeModifier(type: Modifier, condition: unknown, reason: unknown) {
  if (typeof condition === 'function')
    throw Error(`test.${type}() with a function can only be called inside describe block`);
  if (typeof reason === 'function') throw Error([
    'It looks like you are calling test.skip() inside the test and pass a callback.',
    'Pass a condition instead and optional description instead:',
    `test('my test', async ({ page, isMobile }) => {`,
    `  test.skip(isMobile, 'This test is not applicable on mobile');`,
    '});',
  ].join('\n'));
}
function define(layers: FixtureLayer[]) {
  const { definitions, register } = definitionsFor(layers);
  function declare(flags: Partial<Suite>, type?: string) {
    return (title: string, details: Values | Body, callback?: Body) => {
      if (!collection.getStore() || describeScope.getStore()?.finished) {
        throw Error([
          'Playwright Test did not expect test() to be called here.',
          'Most common reasons include:',
          '- You are calling test() in a configuration file.',
          '- You are calling test() in a file that is imported by the configuration file.',
          '- You have two different versions of @playwright/test. This usually happens',
          '  when one of the dependencies in your package.json depends on @playwright/test.',
          '- You are calling test() from an async test.describe() block. Only sync ones are supported.',
        ].join('\n'));
      }
      const body = typeof details === 'function' ? details : callback;
      if (!body) {
        throw Error('Missing test body');
      }
      const state = catalog();
      const entry = Object.assign(new Suite(), flags, annotated(flags, details, type));
      state.specs.push({
        title,
        location: entry.location,
        body,
        definitions,
        register,
        suites: [...state.suites, entry],
      });
    };
  }
  function modifier(kind: 'skip' | 'fail' | 'slow', type: Modifier = kind) {
    function apply(condition?: boolean | string | Body, reason?: string | Body | Values, callback?: Body): void {
      const current = active.getStore();
      if (current) validateRuntimeModifier(type, condition, reason);
      const annotation = { type, description: typeof reason === 'string' ? reason : undefined, location: caller() };
      const run = () => {
        info().annotations.push(annotation);
        if (kind === 'skip') info().markSkipped(annotation.description);
        info()[kind]();
      };
      if (typeof condition === 'function') {
        suite().conditions.push({
          body: condition, title: `${type} modifier`, location: annotation.location, modifier: { type, apply: run },
        });
        return;
      }
      if (typeof condition === 'string' && !current) {
        const details = typeof reason === 'string' ? {} : (reason ?? {});
        declare({ [kind]: true }, type)(condition, details, callback ?? (() => {}));
        return;
      }
      if (arguments.length && !condition) {
        return;
      }
      if (!current) {
        suite()[kind] = true;
        suite().annotations.push(annotation);
        return;
      }
      run();
    }
    return apply;
  }
  const type = Object.assign(declare({}), {
    definitions,
    abort(reason: string) {
      const error = Error(`Test aborted: ${reason}`);
      info().deadline.reject(error);
      throw error;
    },
    describe,
    only: declare({ only: true }),
    skip: modifier('skip'),
    fixme: modifier('skip', 'fixme'),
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
      if (!collection.getStore()) throw Error([
        'Playwright Test did not expect test.use() to be called here.',
        'Most common reasons include:',
        '- You are calling test.use() in a configuration file.',
        '- You are calling test.use() in a file that is imported by the configuration file.',
        '- You have two different versions of @playwright/test. This usually happens',
        '  when one of the dependencies in your package.json depends on @playwright/test.',
        '- You are calling test.use() from an async test.describe() block. Only sync ones are supported.',
      ].join('\n'));
      suite().useLayers.push({source:options,site:caller(),nested:catalog().suites.length > 1});
    },
    beforeEach: hook('beforeEach'),
    afterEach: hook('afterEach'),
    beforeAll: hook('beforeAll'),
    afterAll: hook('afterAll'),
    extend: (extra: Values) => extend(layers, extra),
    step: Object.assign(
      async <T>(
        title: string,
        fn: (step: Pick<ActiveTest, 'skip' | 'attach' | 'titlePath'>) => Promise<T>,
        options?: { box?: boolean; location?: ReturnType<typeof caller>; timeout?: number },
      ) => {
        const box = options?.box ? new Error().stack : undefined;
        const boxedFrames = box ? boxedStackFrames(box) : undefined;
        const callLocation = options?.location ?? (boxedFrames ? locationFromFrame(boxedFrames[0]) : undefined) ?? caller();
        try {
          return await step(
            title,
            'test.step',
            async () => {
              const work = fn({
                titlePath: [...info().titlePath.slice(1), ...stepContext.getStore()!.titles],
                skip: (condition = true, reason?: string) => {
                  if (condition) {
                    throw new StepSkip(reason);
                  }
                },
                attach: info().attachDirect.bind(info()),
              });
              if (!options?.timeout) return work;
              const limit = Promise.withResolvers<never>();
              const timer = setTimeout(() => {
                const err = Object.assign(Error(`Step timeout of ${options.timeout}ms exceeded.`), { name: 'TimeoutError' });
                err.stack = `TimeoutError: Step timeout of ${options.timeout}ms exceeded.\n    at ${callLocation.file}:${callLocation.line}:${callLocation.column}`;
                limit.reject(err);
              }, options.timeout);
              try {
                return await Promise.race([work, limit.promise]);
              } catch (err) {
                work.catch(interrupted => info().record(interrupted));
                throw err;
              } finally {
                clearTimeout(timer);
              }
            },
            callLocation,
            boxedFrames,
          );
        } catch (e) {
          if (e instanceof StepSkip) {
            return;
          }
          if (boxedFrames && e instanceof Error) rewriteBoxedStack(e, boxedFrames);
          throw e;
        }
      },
      {
        skip: async (title: string) =>
          step(title, 'test.step', async () => {
            throw new StepSkip();
          }).catch(() => {}),
      },
    ),
  });
  fixtureLayers.set(type, layers);
  return type;
}
function applyBoxedStack(error: unknown, frame: Frame | undefined) {
  const boxed = boxedFrame(frame);
  if (boxed && error instanceof Error) rewriteBoxedStack(error, boxed);
}
function formatStepError(failure: unknown, frame: Frame) {
  applyBoxedStack(failure, frame);
  if (!failure || failure instanceof Skip || failure instanceof StepSkip) return undefined;
  return { message: String(failure), stack: errorOf(failure).stack };
}
function boxedFrame(frame: Frame | undefined): string[] | undefined {
  for (let cur = frame; cur; cur = cur.parent) {
    if (cur.boxedStack) return cur.boxedStack;
  }
  return undefined;
}
function rewriteBoxedStack(error: Error, frames: string[]) {
  const header = `${error.name || 'Error'}: ${error.message}`;
  error.stack = [header, ...frames].join('\n');
}
function locationFromFrame(frame: string | undefined): ReturnType<typeof caller> | undefined {
  if (!frame) return undefined;
  const match = frame.match(/\(?((?:file:\/\/\/|\/)[^():\s]+):(\d+):(\d+)\)?$/);
  if (!match) return undefined;
  const file = match[1].startsWith('file:///') ? fileURLToPath(match[1]) : match[1];
  return { file, line: Number(match[2]), column: Number(match[3]) };
}
function boxedStackFrames(rawStack: string): string[] {
  const frames = rawStack.split('\n').slice(2);
  const userIdx = frames.findIndex(line => !line.includes(import.meta.dirname + sep) && !line.includes('node:'));
  if (userIdx < 0) return frames;
  const afterHelper = frames.slice(userIdx + 1);
  const hasCaller = afterHelper.some(line => !line.includes(import.meta.dirname + sep) && !line.includes('node:'));
  return hasCaller ? afterHelper : frames.slice(userIdx);
}
export const test = define([]);
export function mergeTests(...tests: object[]) {
  const merged: FixtureLayer[] = [];
  const seen = new Set<Values>();
  for (const test of tests) {
    const layers = fixtureLayers.get(test);
    if (!layers)
      throw Error('mergeTests() accepts "test" functions as parameters.\nDid you mean to call test.extend() with fixtures instead?');
    merged.push(...layers.filter(layer => !seen.has(layer.source)));
    for (const layer of layers) seen.add(layer.source);
  }
  return define(merged);
}
