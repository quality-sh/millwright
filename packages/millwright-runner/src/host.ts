import { parentPort } from 'node:worker_threads';
import {
  active,
  checkPath,
  Deadline,
  ActiveTest,
  errorOf,
  Skip,
  type Suite,
  type Spec,
  type Identity,
  type Status,
  type Attachment,
} from './dsl.ts';
import { install, collect } from './loader.ts';
import { mkdir } from 'node:fs/promises';
import { isolateEnv } from './isolation.ts';
import { pool } from './client.ts';
import { Fixtures, Scope } from './fixtures.ts';
import { discover, finish, initial, defaults, type Case, type Plan } from './plan.ts';

export type Attempt = { id: Identity; test: Case; next: number };
export type Outcome = {
  status: Status;
  expectedStatus: Status;
  errors: { message: string }[];
  attachments: Attachment[];
  peakOverlap: number;
  startTime?: Date;
  duration?: number;
  bodyStart?: number;
  bodyEnd?: number;
};
export type Request = { kind: 'discover' | 'close' | 'resume' } | { kind: 'attempt'; attempt: Attempt };
export type Reply = { kind: 'plan'; plan: Plan } | { kind: 'result'; outcome: Outcome } | { kind: 'closed' };
const bodies = new Set<ActiveTest>();
let peakOverlap = 0;
async function bounded(info: ActiveTest, task: () => Promise<void>) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Deadline('Teardown timeout')), info.timeout || 30000);
  try {
    await Promise.race([task(), timeout.promise]);
  } catch (e) {
    info.record(e);
  } finally {
    clearTimeout(timer);
  }
}
class Slot {
  last?: ActiveTest;
  file = '';
  profile = '';
  async close() {
    const info = this.last;
    if (info) {
      await active.run(info, () => bounded(info, () => this.scope.close(info)));
    }
  }

  specs: Spec[] = [];
  scope = new Scope();
  opened = new Set<Suite>();
  async before(spec: Spec, fixtures: Fixtures, entered: Suite[]) {
    for (const suite of spec.suites) {
      for (const { predicate, apply } of suite.conditions) {
        if (await predicate(await fixtures.args(predicate, [], false), fixtures.info)) {
          apply();
        }
      }
    }
    await fixtures.auto();
    for (const suite of spec.suites) {
      if (!this.opened.has(suite)) {
        this.opened.add(suite);
        for (const fn of suite.beforeAll) {
          await fixtures.invoke(fn, true);
        }
      }
    }
    for (const suite of spec.suites) {
      entered.unshift(suite);
      for (const fn of suite.beforeEach) {
        await fixtures.invoke(fn);
      }
    }
  }
  async after(fixtures: Fixtures, hooks: Suite[], kind: 'afterAll' | 'afterEach') {
    for (const fn of hooks.flatMap((s) => s[kind])) {
      try {
        await fixtures.invoke(fn, kind === 'afterAll');
      } catch (e) {
        fixtures.info.record(e instanceof Skip ? Error(`Cannot skip in ${kind}`) : e);
      }
    }
  }
  async fixtures(info: ActiveTest, spec: Spec) {
    const options = spec.suites.reduce(
      (use, s) => ({ ...use, ...s.use }),
      defaults.get(info.project.name) ?? {},
    );
    info.project = { ...info.project, use: options };
    const profile = JSON.stringify([options.launchOptions, options.channel, options.headless]);
    if (this.profile && this.profile !== profile) {
      await this.close();
      this.scope = new Scope();
    }
    this.profile = profile;
    return new Fixtures(this.scope, info, spec.definitions, options);
  }
  async execute(info: ActiveTest, { test, next }: Attempt) {
    this.last = info;
    const entered: Suite[] = [];
    const spec = this.specs[test.index];
    checkPath(info.outputDir);
    await mkdir(info.outputDir, { recursive: true, mode: 0o700 });
    const fixtures = await this.fixtures(info, spec);
    info.expectedStatus = test.fail ? 'failed' : 'passed';
    info.setTimeout(test.timeout);
    let bodyStart: number | undefined;
    let bodyEnd: number | undefined;
    const run = async () => {
      await this.before(spec, fixtures, entered);
      const args = await fixtures.args(spec.body, [], false);
      if (info.status === 'timedOut') {
        return;
      }
      bodyStart = Date.now();
      bodies.add(info);
      peakOverlap = Math.max(peakOverlap, bodies.size);
      await spec.body(args, info);
      await new Promise<void>((r) => setImmediate(r));
    };
    if (test.skip) {
      info.status = 'skipped';
    } else {
      try {
        await Promise.race([run(), info.deadline.promise]);
      } catch (e) {
        info.record(e);
      }
      bodyEnd = Date.now();
      bodies.delete(info);
      clearTimeout(info.timer);
      await bounded(info, () => this.after(fixtures, entered, 'afterEach'));
    }
    clearTimeout(info.timer);
    await bounded(info, () => fixtures.local.close(info));
    const following =
      info.status === info.expectedStatus || info.status === 'skipped' ? this.specs[next] : null;
    const closing = [...this.opened].reverse().filter((s) => !following?.suites.includes(s));
    await bounded(info, () => this.after(fixtures, closing, 'afterAll'));
    for (const s of closing) {
      this.opened.delete(s);
    }
    if (info.status === 'passed' && info.expectedStatus === 'failed') {
      info.errors.push(Error('Expected to fail, but passed.'));
    }
    if (info.status !== 'skipped' && info.status !== info.expectedStatus) {
      await bounded(info, () => this.after(fixtures, [...this.opened].reverse(), 'afterAll'));
      await this.close();
      slots.delete(info.workerIndex);
    }
    return {
      status: info.status,
      startTime: new Date(info.started),
      duration: info.duration,
      bodyStart,
      bodyEnd,
      expectedStatus: info.expectedStatus,
      errors: info.errors.map((e) => ({ message: e.message })),
      attachments: info.attachments,
      peakOverlap,
    };
  }
}
const slots = new Map<number, Slot>();
async function handle(request: Request): Promise<Reply> {
  if (request.kind === 'resume') {
    await discover(true);
    return { kind: 'closed' };
  }
  if (request.kind === 'discover') {
    return { kind: 'plan', plan: await discover() };
  }
  if (request.kind !== 'attempt') {
    await Promise.all([...slots.values()].map((s) => s.close()));
    await pool.close();
    await finish();
    return { kind: 'closed' };
  }
  const { id } = request.attempt;
  let slot = slots.get(id.workerIndex);
  if (!slot) {
    slot = new Slot();
    slots.set(id.workerIndex, slot);
  }
  if (slot.file !== id.file || slot.last?.project.name !== id.project.name) {
    if (slot.last) {
      await slot.close();
      slot.scope = new Scope();
    }
    slot.file = id.file;
    slot.specs = await catalog(id);
  }
  const info = new ActiveTest(id);
  const current = slot;
  return { kind: 'result', outcome: await active.run(info, () => current.execute(info, request.attempt)) };
}
const registrations = new Map<string, Promise<Spec[]>>();
function catalog(id: Identity) {
  const key = `${id.parallelIndex}:${id.file}`;
  let loaded = registrations.get(key);
  if (!loaded) {
    const saved = id.parallelIndex === 0 ? initial.get(id.file) : undefined;
    loaded = saved ? Promise.resolve(saved) : collect(id.file, id.parallelIndex);
    registrations.set(key, loaded);
    if (saved) {
      initial.delete(id.file);
    }
  }
  return loaded;
}
isolateEnv();
process.on('unhandledRejection', (e) => {
  const owner = active.getStore();
  if (!owner) {
    throw e;
  }
  owner.record(e);
});
install();
parentPort?.on('message', async ({ seq, request }: { seq: number; request: Request }) => {
  try {
    parentPort?.postMessage({ seq, result: await handle(request) });
  } catch (e) {
    parentPort?.postMessage({ seq, error: errorOf(e) });
  }
});
