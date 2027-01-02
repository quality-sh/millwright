import { parentPort } from 'node:worker_threads';
import {
  active,
  step,
  checkPath,
  HookFailure,
  ActiveTest,
  errorOf,
  Skip,
  toTestInfoError,
  type TestInfoError,
  type Suite,
  overridesFor,
  type Spec,
  type Identity,
  type Status,
  type Values,
  type Attachment,
} from './dsl.ts';
import { install, collect, CommonJS } from './loader.ts';
import { ownedAttempt } from './output.ts';
import { join, relative } from 'node:path';
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { exitedWorkers, isolateEnv, loadingEnv } from './isolation.ts';
import { pool } from './client.ts';
import { registerTestIds } from './test-ids.ts';
import { Artifacts, Fixtures, Scope, fixtureScope, prepareFixtures, workerProfiles } from './fixtures.ts';
import { prepareDiscovery, finish, defaults, lastRun, reporterPlan, workerPlan, type Case, type Plan } from './plan.ts';
import type { AriaInlineUpdate } from './aria-patch.ts';

if (Error.stackTraceLimit < 15) Error.stackTraceLimit = 15;
if (process.env.DEBUG_COLORS === undefined && process.env.FORCE_COLOR !== '0' && process.env.NO_COLOR === undefined) {
  process.env.DEBUG_COLORS = '1';
}

export type Attempt = {
  id: Identity;
  entry: string;
  test: Case;
  next: number;
  selected?: number[];
  serialSpecs?: { index: number; titlePath: string[] }[];
};
export type SerializedError = {
  prefix?: string;
  message?: string;
  value?: string;
  stack?: string;
  location?: { file: string; line: number; column: number };
  snippet?: string;
  cause?: SerializedError;
};
function serializeError(error: TestInfoError): SerializedError {
  return {
    message: error.message,
    value: error.value,
    stack: error.stack,
    cause: error.cause ? serializeError(error.cause) : undefined,
  };
}
export type Outcome = {
  status: Status;
  expectedStatus: Status;
  errors: SerializedError[];
  attachments: Attachment[];
  noRetry?: boolean;
  mustRestart?: boolean;
  ariaUpdates?: AriaInlineUpdate[];
  blocked?: number[];
  peakOverlap: number;
  startTime?: Date;
  duration?: number;
  bodyStart?: number;
  bodyEnd?: number;
  interval?: [number, number];
};
type CatalogRequest = { kind: 'configure' } | { kind: 'preflight' } | { kind: 'discover' | 'resume'; failed?: Set<string> }
  | { kind: 'setup'; vars: NodeJS.ProcessEnv };
export type Request =
  | CatalogRequest
  | { kind: 'close'; expired?: number }
  | { kind: 'closeSlot'; parallelIndex: number }
  | { kind: 'drain' }
  | { kind: 'interrupt'; through: number }
  | { kind: 'prepare'; actualWorkers: number }
  | { kind: 'attempt'; attempt: Attempt };
export type Reply = { kind: 'plan'; plan: Plan; vars: NodeJS.ProcessEnv } | { kind: 'result'; outcome: Outcome } | { kind: 'closed' }
  | { kind: 'configured'; plan: Plan; outputs: Set<string>; history: ReturnType<typeof lastRun> }
  | { kind: 'cancelled' }
  | { kind: 'invalid'; message: string; missingTest?: boolean };
const bodies = new Set<ActiveTest>();
const running = new Set<ActiveTest>();
let cancelledThrough = 0;
let peakOverlap = 0;
let native = false;
const nativeEnv = process.env;
let workerStart: NodeJS.ProcessEnv | undefined;
class Slot {
  config = native ? plan : { ...plan, ...structuredClone({ projects: plan.projects, metadata: plan.metadata }) };
  reported?: number;
  artifacts = new Artifacts();
  env = { ...process.env };
  project: string;
  constructor(id: Identity) {
    this.project = id.project.id;
    this.profile = workerProfiles(defaults.get(this.project));
  }
  scratch?: string;
  async workspace(id: Identity) {
    const root = id.project.outputDir;
    checkPath(root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    return (this.scratch ??= await mkdtemp(join(root, `.playwright-artifacts-${id.workerIndex}-`)));
  }
  last?: ActiveTest;
  file = '';
  previous?: Fixtures;
  private ran = 0;
  private recent: string[] = [];
  private remember(info: ActiveTest, skipped: boolean, next: number) {
    const inherited = [...this.opened.values()].some(state => state.skipped);
    if ((skipped || inherited) && next >= 0 && ![...this.opened.keys()].some(s =>
      s.afterAll.length && !this.specs[next].suites.includes(s))) return;
    const [project, , ...titles] = info.titlePath;
    const location = `${relative(process.cwd(),info.file)}:${info.line}:${info.column}`;
    this.ran++;
    this.recent.push([...(project ? [`[${project}]`] : []), location, ...titles].join(' › '));
    if (this.recent.length > 10) this.recent.shift();
  }
  private teardownError(error: TestInfoError): TestInfoError {
    if (!this.ran) return error;
    const count = this.ran === 1 ? '1 test' : `${this.ran} tests`;
    const last = this.ran > this.recent.length ? `, last ${this.recent.length} tests were` : '';
    const detail = `\n\nFailed worker ran ${count}${last}:\n${this.recent.join('\n')}`;
    const msg = error.message ?? error.value ?? '';
    const nextMsg = msg + detail;
    const rawMsg = msg.replace(/^(?:\w+Error|Error): /, '');
    const stack = error.stack?.replace(rawMsg, () => rawMsg + detail);
    return { ...error, message: nextMsg, stack };
  }
  async close() {
    const fixtures = this.previous;
    if (fixtures) {
      const { info } = fixtures;
      await active.run(info, async () => {
        await this.after(fixtures, [...this.opened.keys()].reverse(), 'afterAll');
        this.opened.clear();
        await this.scope.close(info);
        info.clearTimer();
        if (this.reported !== undefined) {
          const errors = info.errors.slice(this.reported);
          const workerInfo = {
            workerIndex: info.workerIndex,
            parallelIndex: info.parallelIndex,
            projectId: info.project.id,
          };
          errors.forEach((error, index) => {
            const unowned = index === errors.length - 1 ? this.teardownError(error) : error;
            parentPort?.postMessage({ unowned: serializeError(unowned), workerInfo });
          });
        }
      });
      this.previous = undefined;
    }
  }

  // @provenance rule: rule_mw_virtual_produced_env
  async dispose() {
    const start = workerStart;
    if (start && !exitedWorkers.has(this.env)) {
      const current = process.env;
      const keys = new Set([...Object.keys(start), ...Object.keys(current)]);
      const changed = [...keys].filter(key => start[key] !== current[key]);
      const produced = Object.fromEntries(changed.map(key => [key, current[key]]));
      if (changed.length) parentPort?.postMessage({ project: this.project, produced });
    }
    await this.close();
    if (this.scratch) {
      await rm(this.scratch, { recursive: true, force: true });
    }
  }
  specs: Spec[] = [];
  catalog = new Map<string, Spec[]>();
  modules = new CommonJS();
  scope = new Scope();
  private readonly profile;
  private workerKey?: string;
  compatible(index: number) {
    const key = this.profile(this.specs[index]);
    this.workerKey ??= key;
    return this.workerKey === key;
  }
  opened = new Map<Suite, { annotations: Values[]; skipped: boolean }>();
  blocked?: number[];
  private inherit(spec: Spec, info: ActiveTest) {
    for (const suite of spec.suites) {
      const state = this.opened.get(suite);
      if (!state) continue;
      for (const annotation of state.annotations) {
        info.annotations.push(annotation);
        if (annotation.type === 'slow') info.slow();
        if (annotation.type === 'fail') info.fail();
        if (annotation.type === 'skip' || annotation.type === 'fixme') state.skipped = true;
      }
    }
  }
  async before(spec: Spec, fixtures: Fixtures, entered: Suite[]) {
    await this.open(spec, fixtures);
    entered.push(...spec.suites.slice().reverse());
    let failure: HookFailure | undefined;
    for (const suite of spec.suites) {
      const error = await this.beforeHooks(suite, fixtures, 'beforeEach');
      failure ??= error;
    }
    if (failure) throw failure;
    await fixtures.prepareTest();
  }
  private async beforeHooks(suite: Suite, fixtures: Fixtures, kind: 'beforeAll' | 'beforeEach', inherited?: Values[]) {
    let failure: HookFailure | undefined;
    const modifiers = suite.conditions.filter(hook => fixtures.workerOnly(hook.body) === (kind === 'beforeAll'));
    for (const fn of [...modifiers, ...suite[kind]]) {
      try {
        await fixtures.invoke(fn, kind, inherited);
      } catch (error) {
        if (error instanceof Skip || exitedWorkers.has(fixtures.info.env)) throw failure ?? error;
        if (fixtures.info.bodyExpired) throw error;
        fixtures.info.record(error);
        failure ??= new HookFailure(errorOf(error).message);
      }
    }
    return failure;
  }
  async open(spec: Spec, fixtures: Fixtures) {
    for (const suite of spec.suites) {
      const inherited = this.opened.get(suite);
      if (inherited) {
        if (inherited.skipped) throw new Skip();
      } else {
        const state = { annotations: [], skipped: false };
        this.opened.set(suite, state);
        try {
          const failure = await this.beforeHooks(suite, fixtures, 'beforeAll', state.annotations);
          if (failure) throw failure;
        } catch (e) {
          if (e instanceof Skip) {
            state.skipped = true;
          } else {
            this.blocked = this.specs.flatMap((spec, i) => (spec.suites.includes(suite) ? [i] : []));
          }
          throw e;
        }
      }
    }
  }
  async after(fixtures: Fixtures, hooks: Suite[], kind: 'afterAll' | 'afterEach') {
    for (const fn of hooks.flatMap((s) => s[kind])) {
      if (exitedWorkers.has(fixtures.info.env) || fixtures.info.teardown?.exhausted) break;
      try {
        await fixtures.invoke(fn, kind);
      } catch (e) {
        fixtures.info.record(e);
        if (kind === 'afterEach' && e instanceof Skip) break;
      }
    }
  }
  async fixtures(info: ActiveTest, spec: Spec) {
    const overrides = overridesFor(spec);
    const configDefaults = defaults.get(info.project.id) ?? {};
    const fixtures = new Fixtures(this.scope, info, spec.definitions, configDefaults, overrides);
    info.project = { ...info.project, use: fixtures.options };
    if (this.scope.disconnected()) {
      await this.close();
      this.scope = new Scope();
      fixtures.worker = this.scope;
    }
    this.reported = undefined;
    return (this.previous = fixtures);
  }
  private async createOutput(info: ActiveTest) {
    checkPath(info.outputDir);
    info.createdOutput = !!(await mkdir(info.outputDir, { recursive: true, mode: 0o700 }));
    if (info.createdOutput || await ownedAttempt(plan.configDir, info.outputDir))
      parentPort?.postMessage({ ownedOutput: info.outputDir });
  }
  async execute(info: ActiveTest, { test, next }: Attempt) {
    this.last = info;
    const entered: Suite[] = [];
    const spec = this.specs[test.index];
    await this.createOutput(info);
    const fixtures = await this.fixtures(info, spec);
    this.remember(info, test.skip, next);
    const save = test.skip ? undefined : await this.artifacts.begin(info, fixtures.options);
    info.expectedStatus = test.fail ? 'failed' : 'passed';
    info.slowed = test.slowed;
    info.setTimeout(test.timeout);
    this.inherit(spec, info);
    let bodyStart: number | undefined;
    let bodyEnd: number | undefined;
    let interval: [number, number] | undefined;
    const run = async () => {
      if (typeof fixtures.options.trace === 'function') throw Error('"trace" option cannot be a function');
      const args = await step('Before Hooks', 'hook', async () => {
        return Promise.race([
          this.before(spec, fixtures, entered).then(() => fixtures.args(spec.body, [], false)),
          info.deadline.promise,
        ]);
      });
      if (!args || info.status === 'timedOut' || info.status === 'interrupted') {
        return;
      }
      bodyStart = Date.now();
      bodies.add(info);
      peakOverlap = Math.max(peakOverlap, bodies.size);
      if (native) interval = [performance.now(), 0];
      try {
        await spec.body(args.params, info);
        await new Promise<void>((r) => setImmediate(r));
      } catch (error) {
        if (!info.timedOut && !info.interrupted) throw error;
        info.record(error);
      }
    };
    if (test.skip || info.attemptId <= cancelledThrough) {
      info.status = test.skip ? 'skipped' : 'interrupted';
      if (test.skip) info.expectedStatus = 'skipped';
      info.clearTimer();
      await this.finishSuites(info, fixtures, next);
    } else {
      running.add(info);
      try {
        await Promise.race([run(), info.deadline.promise]);
      } catch (e) {
        info.record(e);
      }
      bodyEnd = Date.now();
      bodies.delete(info);
      if (interval) interval[1] = performance.now();
      info.finishBody();
      const budget = info.beginTeardown();
      await step('After Hooks', 'hook', async () => {
        await this.after(fixtures, entered, 'afterEach');
        await fixtures.local.close(info);
        await this.finishSuites(info, fixtures, next);
      });
      info.testDuration += budget.duration;
    }
    info.clearTimer();
    await save?.(() => step('Worker Cleanup', 'hook', () => this.close())).catch(e => info.record(e));
    if (shouldDisposeSlot(info)) {
      await this.dispose();
      slots.delete(info.parallelIndex);
    }
    return {
      blocked: this.blocked,
      status: info.status,
      startTime: new Date(info.started),
      duration: Math.floor(info.testDuration),
      bodyStart,
      bodyEnd,
      interval,
      expectedStatus: info.expectedStatus,
      errors: info.errors.map(serializeError),
      annotations: info.annotations,
      attachments: info.attachments,
      noRetry: info.noRetry,
      mustRestart: info.mustRestart,
      ariaUpdates: info.ariaUpdates,
      peakOverlap,
    };
  }
  async finishSuites(info: ActiveTest, fixtures: Fixtures, next: number) {
    const following = info.status === info.expectedStatus || info.status === 'skipped' ? this.specs[next] : null;
    const closing = [...this.opened.keys()].reverse().filter((s) => !following?.suites.includes(s));
    info.teardown = undefined;
    await this.after(fixtures, closing, 'afterAll');
    for (const s of closing) this.opened.delete(s);
  }
}
let plan: Plan;
let discovery: Awaited<ReturnType<typeof prepareDiscovery>>;
const setup = new AbortController();
const slots = new Map<number, Slot>();
function outputOwner() {
  const owner = active.getStore(),
    scope = fixtureScope.getStore();
  if (owner && scope?.closed) {
    return;
  }
  return owner?.attemptId;
}
async function loadCatalog(request: CatalogRequest): Promise<Reply> {
  if (request.kind === 'configure' || request.kind === 'resume') {
    await registerTestIds();
    discovery = await prepareDiscovery();
    if (request.kind === 'configure')
      return { kind: 'configured', plan: discovery.plan, outputs: discovery.outputs, history: lastRun(discovery.plan) };
  }
  if (request.kind === 'setup') {
    Object.assign(process.env, request.vars);
    await discovery.initialize(setup.signal);
    return { kind: 'closed' };
  }
  if (request.kind !== 'discover') await discovery.preflight(request.kind === 'resume');
  if (request.kind === 'preflight') return { kind: 'closed' };
  plan = await discovery.collect(request.failed);
  return { kind: 'plan', plan: reporterPlan(plan), vars: { ...process.env } };
}
async function handle(request: Request, seq: number): Promise<Reply> {
  if (request.kind === 'interrupt') {
    setup.abort();
    cancelledThrough = request.through;
    for (const info of running) if (info.attemptId <= cancelledThrough) info.stop();
    return { kind: 'closed' };
  }
  if (request.kind === 'closeSlot') {
    const slot = slots.get(request.parallelIndex);
    await slot?.dispose();
    slots.delete(request.parallelIndex);
    return { kind: 'closed' };
  }
  if (request.kind === 'prepare') {
    native = true;
    process.env = nativeEnv;
    workerStart = { ...process.env };
    await registerTestIds();
    plan = await workerPlan();
    plan.metadata.actualWorkers = request.actualWorkers;
    return { kind: 'closed' };
  }
  if (request.kind === 'close' || request.kind === 'drain') {
    if (request.kind === 'close') setup.abort();
    await Promise.all([...slots.values()].map((s) => s.dispose()));
    slots.clear();
    if (request.kind === 'drain') return { kind: 'closed' };
    await pool.close();
    await finish(unowned => parentPort?.postMessage({ unowned: { message: unowned.message, stack: unowned.stack } }), request.expired);
    return { kind: 'closed' };
  }
  if (request.kind === 'attempt') return attempt(request.attempt, seq);
  return loadCatalog(request);
}
async function loadGroup({id, entry}: Attempt) {
  let slot = slots.get(id.parallelIndex);
  if (slot?.last?.workerIndex !== id.workerIndex) {
    await slot?.dispose();
    slot = new Slot(id);
    slots.set(id.parallelIndex, slot);
  }
  if (slot.file !== entry) {
    slot.specs = slot.catalog.get(entry) ?? (await catalog(id, slot, entry));
    slot.catalog.set(entry, slot.specs);
    slot.file = entry;
  }
  return slot;
}
function shouldDisposeSlot(info: ActiveTest) {
  return info.mustRestart || (info.status !== 'skipped' && info.status !== info.expectedStatus);
}
function specMatchesPath(spec: Spec | undefined, casePath: string[]): boolean {
  if (!spec) return false;
  const specPath = [...spec.suites.map(s => s.title).filter(Boolean), spec.title];
  return specPath.length === casePath.length && specPath.every((part, i) => part === casePath[i]);
}
function validateAttempt(slot: Slot, task: Attempt): Extract<Reply, { kind: 'invalid' }> | undefined {
  const missingMsg = 'Error: Test not found in the worker process. Make sure test title does not change.';
  if (task.serialSpecs?.some(item => !specMatchesPath(slot.specs[item.index], item.titlePath.slice(2)))) {
    return { kind: 'invalid', message: missingMsg };
  }
  if (task.selected) {
    const message = prepareGroup(slot, task.selected);
    if (message) return { kind: 'invalid', message: `Error: ${message}` };
  }
  if (!specMatchesPath(slot.specs[task.test.index], task.test.titlePath.slice(2))) {
    return { kind: 'invalid', missingTest: task.test.serial < 0, message: missingMsg };
  }
  if (!slot.compatible(task.test.index)) {
    slot.opened.clear();
    return { kind: 'invalid', message: [
      'Error: Playwright detected inconsistent test.use() options.',
      'Most common mistakes that lead to this issue:',
      '  - Calling test.use() outside of the test file, for example in a common helper.',
      '  - One test file imports from another test file.',
    ].join('\n') };
  }
  return undefined;
}
async function attempt(task: Attempt, seq: number): Promise<Reply> {
  const { id } = task;
  const slot = await loadGroup(task);
  if (id.attemptId <= cancelledThrough) return { kind: 'cancelled' };
  const invalid = validateAttempt(slot, task);
  if (invalid) return invalid;
  const project = slot.config.projects.find(p => p.id === id.project.id);
  if (!project) {
    return {
      kind: 'invalid',
      message: `Error: Project "${id.project.name}" not found in the worker process. Make sure project name does not change.`,
    };
  }
  parentPort?.postMessage({started:seq});
  id.project = project;
  const info = new ActiveTest(id, slot.config, slot.env, await slot.workspace(id), task.entry);
  const outcome = await active.run(info, () => slot.execute(info, task)).finally(() => running.delete(info));
  slot.reported = info.errors.length;
  if (
    info.createdOutput &&
    (plan.preserveOutput === 'never' ||
      (plan.preserveOutput === 'failures-only' && info.status === info.expectedStatus))
  ) {
    await rm(id.outputDir, { recursive: true, force: true });
  } else if (info.createdOutput) {
    await rmdir(id.outputDir).catch((e) => {
      if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) throw e;
    });
  }
  return { kind: 'result', outcome };
}
function prepareGroup(slot: Slot, selected: number[]) {
  const configured = Object.keys(defaults.get(slot.project) ?? {});
  return loadingEnv.run(slot.env, () => {
    for (const index of selected) {
      const spec = slot.specs[index];
      if (!spec) continue;
      const message = prepareFixtures(spec, slot.project, configured);
      if (message) return message;
    }
  });
}
function catalog(id: Identity, slot: Slot, entry: string) {
  Object.assign(slot.env, {
    TEST_WORKER_INDEX: String(id.workerIndex),
    TEST_PARALLEL_INDEX: String(id.parallelIndex),
  });
  return loadingEnv.run(slot.env, () => collect(entry, id.workerIndex, native ? null : slot.modules));
}
isolateEnv();
for (const stream of ['stdout', 'stderr'] as const) {
  process[stream].write = (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | (() => void),
    callback?: () => void,
  ) => {
    if (typeof chunk === 'string' && typeof encoding === 'string' && !/^utf-?8$/i.test(encoding)) {
      chunk = Buffer.from(chunk, encoding);
    }
    const done = typeof encoding === 'function' ? encoding : callback;
    parentPort?.postMessage({
      event: { kind: 'output', stream, chunk, attemptId: outputOwner() },
    });
    if (done) {
      process.nextTick(done);
    }
    return true;
  };
}
function contain(e: unknown) {
  const owner = active.getStore();
  if (!owner) {
    parentPort?.postMessage({ unowned: serializeError(toTestInfoError(e)) });
    return;
  }
  owner.mustRestart = true;
  owner.interrupt(e);
}
process.on('unhandledRejection', contain);
process.on('uncaughtException', contain);
install();
parentPort?.on('message', async ({ seq, request }: { seq: number; request: Request }) => {
  try {
    parentPort?.postMessage({ seq, result: await handle(request, seq) });
  } catch (e) {
    parentPort?.postMessage({ seq, error: errorOf(e) });
  }
});
