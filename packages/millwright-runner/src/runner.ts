#!/usr/bin/env node
import { flags } from './flags.ts';
import { service, stopServices } from './server.ts';
import { spawnSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { checkPath } from './dsl.ts';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { report } from './report.ts';
import { label, catalog, testId, type Event, type Test } from './results.ts';
import { packed, Supervisor, type Launch } from './engine.ts';
import { proxyTelemetry, schedule, stopScheduler } from './scheduler.ts';
import { projectPhases, workerEnvironment } from './projects.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Case, Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';

const supervisor = new Supervisor();
let hostErrors = 0;
let reporter: Awaited<ReturnType<typeof report>> | undefined;
const pendingEvents: (Event | Error)[] = [];
function deliver(event: Event | Error) {
  try {
    if (event instanceof Error) {
      if (reporter) {
        reporter.error({ message: event.message, stack: event.stack });
      } else {
        console.error(event);
      }
    } else if (reporter) {
      reporter.event(event);
    } else if (event.kind === 'output') {
      process[event.stream].write(event.chunk);
    }
  } catch (e) {
    console.error(e);
  }
}
function receive(event: Event | Error) {
  if (reporter) {
    deliver(event);
  } else {
    pendingEvents.push(event);
  }
}
function flush() {
  pendingEvents.splice(0).forEach(deliver);
}
const inherited = new Map<string, NodeJS.ProcessEnv>();
const produced = new Map<string, NodeJS.ProcessEnv>();
type HostMessage =
  | { started: number }
  | { project: string; produced: NodeJS.ProcessEnv }
  | { seq: number; result: Reply; error?: Error } | { launch: Launch } | { unowned: Error } | { event: Event };
class Host {
  thread: Worker;
  seq = 0;
  pending = new Map<number, PromiseWithResolvers<Reply> & { begin?: () => void }>();
  exited = false;
  constructor(env?: NodeJS.ProcessEnv) {
    this.thread = new Worker(new URL('./host.' + import.meta.url.split('.').at(-1), import.meta.url), {
      argv: process.argv.slice(2), env,
    });
    this.thread.on('message', (message: HostMessage) => {
      if ('started' in message) {
        this.pending.get(message.started)?.begin?.();
        return;
      }
      if ('produced' in message) {
        produced.set(message.project, { ...produced.get(message.project), ...message.produced });
        return;
      }
      if ('event' in message) {
        receive(message.event);
        return;
      }
      if ('launch' in message) {
        void supervisor.serve(message.launch);
        return;
      }
      if ('unowned' in message) {
        hostErrors++;
        receive(message.unowned);
        return;
      }
      const { seq, result, error } = message;
      const call = this.pending.get(seq);
      this.pending.delete(seq);
      if (error) {
        call?.reject(error);
      } else {
        call?.resolve(result);
      }
    });
    this.thread.on('error', (e) => this.fail(e));
    this.thread.on('exit', (code) => this.fail(Error(`Worker exited unexpectedly (${code})`)));
  }
  fail(e: Error) {
    if (this.exited) return;
    this.exited = true;
    if (!this.pending.size && !stopping) {
      hostErrors++;
      receive(e);
    }
    for (const p of this.pending.values()) {
      p.reject(e);
    }
    this.pending.clear();
  }
  call(request: Request, begin?: () => void) {
    if (this.exited) {
      throw Error('Worker exited unexpectedly');
    }
    const seq = ++this.seq;
    const pending = Promise.withResolvers<Reply>();
    this.pending.set(seq, { ...pending, begin });
    this.thread.postMessage({ seq, request });
    return pending.promise;
  }
  async close() {
    if (this.exited) {
      return;
    }
    try {
      await this.call({ kind: 'close' });
    } finally {
      this.exited = true;
      await this.thread.terminate();
    }
  }
}
let host: Host;
let environment: NodeJS.ProcessEnv;
const isolated = new Map<number, { index: number; host: Host }>();
let separate = false;
function workerError(error: Error) {
  hostErrors++;
  receive(error);
}
async function executionHost({ parallelIndex, workerIndex, project }: Identity) {
  if (!separate) return host;
  const previous = isolated.get(parallelIndex);
  if (previous?.index === workerIndex && !previous.host.exited) return previous.host;
  await previous?.host.close().catch(workerError);
  const next = new Host({
    ...workerEnvironment(environment, inherited.get(project.id)),
    TEST_WORKER_INDEX: String(workerIndex), TEST_PARALLEL_INDEX: String(parallelIndex),
  });
  isolated.set(parallelIndex, { index: workerIndex, host: next });
  try {
    await next.call({ kind: 'prepare', actualWorkers: (await ready).metadata.actualWorkers });
  } catch (error) {
    isolated.delete(parallelIndex);
    await next.close();
    throw error;
  }
  return next;
}
async function closeWorkers() {
  const workers = [...isolated.values()];
  const results = await Promise.allSettled(workers.map(w => w.host.close()));
  isolated.clear();
  for (const result of results) {
    if (result.status === 'rejected') {
      workerError(result.reason);
    }
  }
}
let ready: Promise<Plan>;
let stopping = false;
function start(resume = false) {
  host = new Host();
  ready = host.call({ kind: resume ? 'resume' : 'discover' }).then((reply) => {
    if (reply.kind !== 'plan') {
      throw Error('Expected catalog');
    }
    return reply.plan;
  });
  return ready;
}
async function execute(attempt: Attempt, begin: () => void): Promise<Outcome | { invalid: string }> {
  let started = false;
  try {
    if (host.exited && !stopping) {
      start(true);
    }
    await ready;
    const target = await executionHost(attempt.id);
    const reply = await target.call({ kind: 'attempt', attempt }, () => {
      started = true;
      begin();
    });
    if (reply.kind === 'invalid') return { invalid: reply.message };
    if (reply.kind !== 'result') {
      throw Error('Expected outcome');
    }
    return reply.outcome;
  } catch (e) {
    if (!started) begin();
    return {
      status: 'failed',
      expectedStatus: 'passed',
      errors: [{ message: String(e), stack: e instanceof Error ? e.stack : undefined }],
      attachments: [],
      peakOverlap: 0,
    };
  }
}
let worker = 0,
  attemptId = 0;
async function attemptResult(blocked: boolean, attempt: Attempt, begin: () => void): Promise<Outcome | { invalid: string }> {
  if (blocked) {
    begin();
    return { status: 'skipped', expectedStatus: 'passed', errors: [], attachments: [], peakOverlap: 0 };
  }
  return execute(attempt, begin);
}
function retries(test: Group['tests'][number], result: Outcome) {
  if (!test.rules) return test.retries;
  const matches = (re?: RegExp) =>
    !re || result.errors.some((e) => new RegExp(re).test(stripVTControlCharacters(e.message)));
  return Math.max(0, ...test.rules.filter((r) => matches(r.condition)).map((r) => r.count));
}
function unexpected(result: Outcome) {
  return result.status !== 'skipped' && result.status !== result.expectedStatus;
}
function failedAttempt(test: Group['tests'][number], result: Outcome) {
  return { limit: retries(test, result), affected: result.blocked ?? [] };
}
function flaky(retry: number, plan: Plan) {
  return retry && plan.failOnFlakyTests;
}
function halt(job: Group, stop: () => boolean, limit: number, count: number) {
  return stopping || stop() || (!job.cleanup && limit > 0 && count >= limit);
}
function groupAttempts({tests}: Group, blocked: Set<number>) {
  let preparedWorker: number | undefined;
  return (id: Identity, i: number): Attempt => {
    const selected = preparedWorker === id.workerIndex ? undefined :
      tests.slice(i).map(t => t.index).filter(index => !blocked.has(index));
    preparedWorker = id.workerIndex;
    return { id, test: tests[i], next: tests[i + 1]?.index ?? -1, selected };
  };
}
const projects = new Map<string, Plan['projects'][number]>();
const outputs = new Map<string, number>();
const indices = new Map<number, { key: string; index: number }>();
function retrySlot(job: Group, workers: number) {
  for (let slot = 0; slot < workers; slot++) {
    if (indices.get(slot)?.key === job.workerKey) return slot;
  }
  return 0;
}
type RunGroup = Parameters<typeof schedule>[1];
function phaseDispatcher(strategy: Plan['retryStrategy'], groups: Group[], run: RunGroup): RunGroup {
  if (strategy !== 'isolated' || process.env.MILLWRIGHT_COORDINATOR_URL) return run;
  const remaining = new Map<string, number>();
  function adjust(job: Group, delta: number) {
    const count = (remaining.get(job.workerKey) ?? 0) + delta;
    remaining.set(job.workerKey, count);
    return count;
  }
  for (const job of groups) adjust(job, 1);
  return async (job, slot, stop, defer) => {
    if (job.tests.every(t => t.skip)) return run(job, slot, stop, defer);
    const failures = await run(job, slot, stop, retry => {
      adjust(retry, 1);
      defer(retry);
    });
    const pending = adjust(job, -1);
    if (indices.get(slot)?.key === job.workerKey) {
      const compatible = [...indices.values()].filter(w => w.key === job.workerKey);
      if (compatible.length > pending) indices.delete(slot);
    }
    return failures;
  };
}
function workerFor(job: Group, parallelIndex: number) {
  if (parallelIndex < 0) return -1;
  const previous = indices.get(parallelIndex);
  const workerIndex = previous?.key === job.workerKey ? previous.index : worker++;
  indices.set(parallelIndex, { key: job.workerKey, index: workerIndex });
  return workerIndex;
}
function identity(job: Group, i: number, parallelIndex: number, retry: number): Identity {
  const workerIndex = workerFor(job, parallelIndex);
  const { title, titlePath, tags, annotations, expectTimeout, line, column } = job.tests[i];
  const project = projects.get(job.project)!;
  const file = titlePath[1].replace(/(\.(spec|test))?\.[^.]+$/, '');
  const name = [
    file,
    ...titlePath.slice(2),
    job.project,
    retry ? `retry${retry}` : '',
    job.repeat ? `repeat${job.repeat}` : '',
  ]
    .filter(Boolean)
    .join('-')
    .replace(/[^\w-]+/g, '-');
  const base = join(project.outputDir, name.slice(0, 180) || 'test');
  let outputDir = base;
  while (outputs.has(outputDir)) {
    const count = (outputs.get(base) ?? 0) + 1;
    outputs.set(base, count);
    outputDir = `${base}-${count}`;
  }
  outputs.set(outputDir, 0);
  return {
    testId: testId(job, job.tests[i]),
    reportSteps: reporter?.reportSteps,
    reportTitles: reporter?.reportTitles,
    attemptId: ++attemptId,
    title,
    titlePath,
    tags,
    annotations,
    expectTimeout,
    project,
    line,
    column,
    repeatEachIndex: job.repeat,
    file: job.file,
    retry,
    workerIndex,
    parallelIndex,
    outputDir,
  };
}
function segment(job: Group, i: number) {
  const serial = job.tests[i].serial;
  let end = i;
  if (serial >= 0) {
    while (job.tests[end + 1]?.serial === serial) {
      end++;
    }
  }
  return end;
}
function loadFailureOrder(job: Group, first: number) {
  const pending = new Set(job.tests.slice(first));
  const unreported = (job.dispatch ?? job.tests).filter(test => pending.has(test));
  return { unreported, candidates: unreported.concat(job.tests.slice(0, first)) };
}
function retryOrder(job: Group, start: number, end: number, failed: Case) {
  const tail = new Set(job.tests.slice(end + 1));
  const remaining = (job.dispatch ?? job.tests).filter(test => tail.has(test));
  const serial = job.tests.slice(start, end + 1).filter(test => test !== failed);
  return remaining.concat(failed, serial);
}
async function run() {
  const plan = await start();
  if (plan.list && !plan.errors) {
    return list(plan);
  }
  return runPlan(plan);
}
function list(plan: Plan) {
  flush();
  const tests = catalog(plan).suite.allTests();
  console.log('Listing tests:');
  for (const test of tests) {
    console.log(`  ${label(test)}`);
  }
  const files = new Set(tests.map((t) => t.location.file)).size;
  console.log(`Total: ${tests.length} test${tests.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`);
  return hostErrors ? 1 : 0;
}
function configureProxy(plan: Plan) {
  const env = process.env;
  if (!packed && !env.MW_PROXY_BINARY) {
    return;
  }
  const origins = new Set(
    plan.projects.flatMap(({ baseURL }) =>
      typeof baseURL === 'string' && /^https?:/.test(baseURL) ? [new URL(baseURL).origin] : [],
    ),
  );
  if (origins.size === 1) {
    env.MW_SUT_ORIGIN ??= [...origins][0];
  }
  if (env.MW_SUT_ORIGIN && env.MW_PROXY_BINARY) {
    env.MW_ASSET_PROXY = env.MW_PROXY_BINARY;
  }
}
async function setup(plan: Plan) {
  const vars = {};
  for (const server of [plan.webServer ?? []].flat()) await service(server, plan, vars);
  const setup = await host.call({ kind: 'setup', vars });
  if (setup.kind !== 'environment') throw Error('Expected worker environment');
  environment = setup.vars;
}
async function runPlan(plan: Plan) {
  configureProxy(plan);
  for (const project of plan.projects) {
    projects.set(project.id, project);
  }
  const output = (reporter = await report(plan));
  flush();
  if (plan.errors) {
    for (const error of plan.errors) output.error({
      message: error.message,
      stack: error.message.startsWith('No tests found') ? String(error) : error.stack,
    });
    return output.finish(1);
  }
  if (plan.globalTimeout) {
    setTimeout(() => terminate(1), plan.globalTimeout).unref();
  }
  try {
    await setup(plan);
  } catch (e) {
    output.error({
      message: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
    });
    return output.finish(1);
  }
  let failures = 0;
  const attempts = new WeakMap<Case, number>();
  const retryOf = (test: Case) => attempts.get(test) ?? 0;
  const group: RunGroup = async (job, slot, stop, defer) => {
    if (!job.tests.every(t => t.skip)) return runGroup(job, slot, stop, defer);
    if (halt(job, stop, plan.maxFailures, failures)) return 0;
    for (const [index, test] of job.tests.entries()) {
      const id = identity(job, index, -1, retryOf(test));
      output.begin(id, test);
      output.end(id, { status: 'skipped', expectedStatus: 'skipped', errors: [], attachments: [], peakOverlap: 0 });
    }
    return 0;
  };
  async function failedLoad(job: Group, first: number, message: string, retry: number, slot: number,
    stop: () => boolean, defer: (retry: Group) => void): Promise<number> {
    indices.delete(slot);
    const outcome: Outcome = {
      status: 'failed', expectedStatus: 'passed', errors: [{ message, stack: message }], attachments: [], peakOverlap: 0,
    };
    const { unreported, candidates } = loadFailureOrder(job, first);
    const failed = retryOf(unreported[0]) >= retries(unreported[0], outcome);
    if (failed) failures++;
    const reporting = { ...job, tests: unreported };
    for (const [index, test] of unreported.entries()) {
      if (index && !job.cleanup && plan.maxFailures && failures >= plan.maxFailures) break;
      const id = identity(reporting, index, -1, retryOf(test));
      attempts.set(test, id.retry + 1);
      output.begin(id, test);
      output.end(id, index ? { ...outcome, status: 'skipped', errors: [] } : outcome);
    }
    const count = Number(failed);
    const dispatch = candidates.filter(test => retryOf(test) <= retries(test, outcome));
    if (!dispatch.length) return count;
    const tests = dispatch.toSorted((a,b) => a.index - b.index);
    const next = { ...job, tests, dispatch, key: `${job.key}:load:${retry}` };
    if (plan.retryStrategy === 'immediate') return count + await group(next, slot, stop, defer);
    defer(next);
    return count;
  }
  async function runGroup(job: Group, slot: number, stop: () => boolean, defer: (retry: Group) => void) {
    let count = 0;
    const blocked = new Set<number>();
    const attempt = groupAttempts(job, blocked);
    for (let start = 0; start < job.tests.length;) {
      if (blocked.has(job.tests[start].index)) {
        start++;
        continue;
      }
      const end = segment(job, start);
      for (let retry = retryOf(job.tests[start]); ; retry++) {
        let limit: number | undefined;
        let affected: number[] = [];
        for (let i = start; i <= end; i++) {
          if (halt(job, stop, plan.maxFailures, failures)) {
            return count;
          }
          const test = job.tests[i];
          const id = identity(job, i, slot, retryOf(test));
          const task = attempt(id, i);
          const outcome = await attemptResult(limit !== undefined, task, () => output.begin(id, test));
          if ('invalid' in outcome) {
            const tests = job.tests.slice(start).filter(t => !blocked.has(t.index));
            return count + await failedLoad({ ...job, tests }, tests.indexOf(test), outcome.invalid, retry, slot, stop, defer);
          }
          attempts.set(test, id.retry + 1);
          output.end(id, outcome);
          if (unexpected(outcome)) {
            job = { ...job, dispatch: retryOrder(job, start, end, test) };
            ({ limit, affected } = failedAttempt(test, outcome));
          }
        }
        if (limit === undefined) {
          if (flaky(retry, plan)) {
            failures++;
            count++;
          }
          break;
        }
        indices.delete(slot);
        if (retry >= limit) {
          affected.forEach((i) => blocked.add(i));
          failures++;
          count++;
          break;
        }
        if (plan.retryStrategy !== 'immediate') {
          defer({
            ...job,
            key: `${job.key}:retry:${start}:${retry}`,
            tests: job.tests.slice(start, end + 1),
          });
          break;
        }
      }
      start = end + 1;
    }
    return count;
  }
  await phases(plan, group);
  if (stopping) {
    return 1;
  }
  await host.close();
  await saveLast(plan, output.suite.allTests(), failures + hostErrors);
  return output.finish(failures + hostErrors);
}
async function saveLast(plan: Plan, tests: Test[], failures: number) {
  const last = join(plan.outputDir, '.last-run.json');
  checkPath(last);
  await mkdir(plan.outputDir, { recursive: true });
  const failedTests = tests.filter((t) => t.outcome() === 'unexpected').map((t) => t.id);
  await writeFile(last, JSON.stringify({ status: failures ? 'failed' : 'passed', failedTests }));
}
async function phases(plan: Plan, group: RunGroup) {
  const failed = new Set<string>();
  const producers = new Set(plan.groups.flatMap(g => g.envFrom));
  const telemetry = proxyTelemetry(async () => (await supervisor.proxy)?.server);
  for (const batch of projectPhases(plan)) {
    if (stopping) {
      return 1;
    }
    indices.clear();
    for (const [project, jobs] of Map.groupBy(batch, g => g.project)) {
      const vars = jobs[0].envFrom.reduce<NodeJS.ProcessEnv>((env, id) => ({ ...env, ...produced.get(id) }), {});
      inherited.set(project, vars);
      produced.set(project, vars);
    }
    const groups = batch.filter(job => {
      if (!job.dependencies.some(d => failed.has(d))) return true;
      failed.add(job.project);
      return false;
    });
    if (!groups.length) continue;
    separate = groups.some(g => g.isolated || g.workerKey !== groups[0].workerKey ||
      producers.has(g.project) || g.envFrom.length > 0);
    const workers = process.env.MILLWRIGHT_COORDINATOR_URL ?
      Math.min(plan.workers, groups[0].workerLimit ?? plan.workers) : plan.workers;
    try {
      const maxFailures = groups[0].cleanup ? 0 : plan.maxFailures;
      const run: RunGroup = async (job, ...args) => {
        const count = await group(job, ...args);
        if (count) failed.add(job.project);
        return count;
      };
      const dispatch = phaseDispatcher(plan.retryStrategy, groups, run);
      await schedule({ ...plan, workers, groups, maxFailures }, dispatch, telemetry, retrySlot);
    } finally {
      await closeWorkers();
      if (!separate && !host.exited) await host.call({kind:'drain'}).catch(workerError);
      if (hostErrors) for (const g of groups) failed.add(g.project);
    }
  }
}
async function shutdown() {
  stopScheduler();
  if (stopping) {
    return;
  }
  try {
    await closeWorkers();
    await host?.close();
  } finally {
    flush();
    await stopServices();
    await supervisor.close();
  }
}
function terminate(code: number) {
  if (stopping) {
    return;
  }
  stopping = true;
  flush();
  stopScheduler();
  void Promise.allSettled([
    stopServices(),
    host?.thread.terminate(),
    ...[...isolated.values()].map(w => w.host.thread.terminate()),
    supervisor.close(),
    reporter?.finish(1, true),
  ]).then(() => process.exit(code));
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => terminate(signal === 'SIGINT' ? 130 : 143));
}
const args = process.argv.slice(2);
const command = ['merge-reports', 'show-report'].includes(args[0]);
if (command || flags.some((a) => ['--watch', '--pause', '--debug', '--ui'].includes(a))) {
  process.exitCode =
    spawnSync('npx', ['playwright', ...(command ? args : ['test', ...args])], { stdio: 'inherit' }).status ?? 1;
} else {
  process.exitCode = await run()
    .finally(shutdown)
    .catch((error) => {
      console.error(error);
      return 1;
    });
}
