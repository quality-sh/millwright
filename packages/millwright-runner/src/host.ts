import { parentPort } from 'node:worker_threads';
import {
  active,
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
import { Fixtures, Scope, pool } from './fixtures.ts';
import { discover, initial, defaults, type Case, type Plan } from './plan.ts';

export type Attempt = { id: Identity; test: Case; next: number };
export type Outcome = {
  status: Status;
  expectedStatus: Status;
  errors: { message: string }[];
  attachments: Attachment[];
  peakOverlap: number;
};
export type Request = { kind: 'discover' | 'close' } | { kind: 'attempt'; attempt: Attempt };
export type Reply = { kind: 'plan'; plan: Plan } | { kind: 'result'; outcome: Outcome } | { kind: 'closed' };
const bodies = new Set<ActiveTest>();
let peakOverlap = 0;
class Slot {
  specs: Spec[] = [];
  scope = new Scope();
  opened = new Set<Suite>();
  async before(spec: Spec, fixtures: Fixtures) {
    for (const suite of spec.suites) {
      for (const { predicate, apply } of suite.conditions) {
        if (await predicate(await fixtures.args(predicate, [], false), fixtures.info)) {
          apply();
        }
      }
      if (!this.opened.has(suite)) {
        this.opened.add(suite);
        for (const fn of suite.beforeAll) {
          await fixtures.invoke(fn, true);
        }
      }
    }
    for (const fn of spec.suites.flatMap((s) => s.beforeEach)) {
      await fixtures.invoke(fn);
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
  async execute(info: ActiveTest, { test, next }: Attempt) {
    const spec = this.specs[test.index];
    const options = spec.suites.reduce((use, s) => ({ ...use, ...s.use }), defaults);
    const fixtures = new Fixtures(this.scope, info, spec.definitions, options);
    info.expectedStatus = test.fail ? 'failed' : 'passed';
    info.setTimeout(test.timeout);
    const run = async () => {
      await fixtures.auto();
      await this.before(spec, fixtures);
      const args = await fixtures.args(spec.body, [], false);
      if (info.status === 'timedOut') {
        return;
      }
      bodies.add(info);
      peakOverlap = Math.max(peakOverlap, bodies.size);
      await spec.body(args, info);
    };
    if (test.skip) {
      info.status = 'skipped';
    } else {
      try {
        await Promise.race([run(), info.deadline.promise]);
      } catch (e) {
        info.record(e);
      }
      bodies.delete(info);
      clearTimeout(info.timer);
      await this.after(fixtures, [...spec.suites].reverse(), 'afterEach');
    }
    clearTimeout(info.timer);
    await fixtures.local.close(info);
    const following =
      info.status === info.expectedStatus || info.status === 'skipped' ? this.specs[next] : null;
    const closing = [...this.opened].reverse().filter((s) => !following?.suites.includes(s));
    await this.after(fixtures, closing, 'afterAll');
    for (const s of closing) {
      this.opened.delete(s);
    }
    if (!following) {
      await this.scope.close(info);
      slots.delete(info.workerIndex);
    }
    return {
      status: info.status,
      expectedStatus: info.expectedStatus,
      errors: info.errors.map((e) => ({ message: e.message })),
      attachments: info.attachments,
      peakOverlap,
    };
  }
}
const slots = new Map<number, Slot>();
async function handle(request: Request): Promise<Reply> {
  if (request.kind === 'discover') {
    return { kind: 'plan', plan: await discover() };
  }
  if (request.kind !== 'attempt') {
    await pool.close();
    return { kind: 'closed' };
  }
  const { id } = request.attempt;
  let slot = slots.get(id.workerIndex);
  if (!slot) {
    slot = new Slot();
    slot.specs = initial.get(id.file) ?? (await collect(id.file, id.workerIndex));
    initial.delete(id.file);
    slots.set(id.workerIndex, slot);
  }
  const info = new ActiveTest(id);
  const current = slot;
  return { kind: 'result', outcome: await active.run(info, () => current.execute(info, request.attempt)) };
}
install();
parentPort?.on('message', async ({ seq, request }: { seq: number; request: Request }) => {
  try {
    parentPort?.postMessage({ seq, result: await handle(request) });
  } catch (e) {
    parentPort?.postMessage({ seq, error: errorOf(e) });
  }
});
