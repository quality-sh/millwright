#!/usr/bin/env node
import { flags } from './flags.ts';
import { service, stopServices } from './server.ts';
import { spawnSync } from 'node:child_process';
import { workerExit } from './dsl.ts';
import { Worker } from 'node:worker_threads';
import { join, relative, sep } from 'node:path';
import { safeName, shortTitle } from './artifact-names.ts';
import { stripVTControlCharacters } from 'node:util';
import { loadReporters, report, type WorkerErrorInfo } from './report.ts';
import { diagnostic, formatted, type Diagnostic, type Event, type Test } from './results.ts';
import { packed, Supervisor, type Launch } from './engine.ts';
import { proxyTelemetry, schedule, stopScheduler, type Enqueue } from './scheduler.ts';
import { projectPhases, workerEnvironment } from './projects.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Case, Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';
import { applyAriaInlineUpdates, type AriaInlineUpdate } from './aria-patch.ts';

const supervisor = new Supervisor();
let hostErrors = 0;
let quietMode = false;
let reporter: Awaited<ReturnType<typeof report>> | undefined;
type PendingItem = Event | { kind: 'unowned'; error: Diagnostic; workerInfo?: WorkerErrorInfo };
const pendingEvents: PendingItem[] = [];
function formatThrownDiagnostic(error: Error, raw = false): Diagnostic {
  const hasPrefix = raw || /^(?:\w+Error|Error): /.test(error.message);
  const message = hasPrefix ? error.message : `${error.name || 'Error'}: ${error.message}`;
  const isNoTests = message.replace(/^Error: /, '').startsWith('No tests found');
  return { message, stack: isNoTests ? undefined : error.stack };
}
function deliver(item: PendingItem) {
  try {
    if (item.kind === 'unowned') {
      if (reporter) {
        reporter.error(item.error, item.workerInfo);
      } else {
        console.error(formatted(diagnostic(item.error)));
      }
    } else if (reporter) {
      reporter.event(item);
    } else if (item.kind === 'output') {
      process[item.stream].write(item.chunk);
    }
  } catch (e) {
    console.error(e);
  }
}
function receive(event: PendingItem) {
  if (reporter) {
    deliver(event);
  } else if (event.kind === 'output' && event.attemptId === undefined) {
    if (!quietMode) process[event.stream].write(event.chunk);
  } else {
    pendingEvents.push(event);
  }
}
function flush() {
  pendingEvents.splice(0).forEach(deliver);
}
const inherited = new Map<string, NodeJS.ProcessEnv>();
const produced = new Map<string, NodeJS.ProcessEnv>();
const shutdownLimitMs = 500;
type HostMessage =
  | { started: number }
  | { ownedOutput: string }
  | { project: string; produced: NodeJS.ProcessEnv }
  | { seq: number; result: Reply; error?: Error }
  | { launch: Launch }
  | { unowned: Diagnostic; workerInfo?: WorkerErrorInfo }
  | { event: Event };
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
      if ('ownedOutput' in message) {
        ownedOutputs.add(message.ownedOutput);
        return;
      }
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
        receive({ kind: 'unowned', error: message.unowned, workerInfo: message.workerInfo });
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
    this.thread.on('exit', (code) => this.fail(workerExit(code)));
  }
  fail(e: Error) {
    if (this.exited) return;
    this.exited = true;
    if (!this.pending.size && !stopping) {
      hostErrors++;
      receive({ kind: 'unowned', error: formatThrownDiagnostic(e) });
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
  async close(expired?: number) {
    if (this.exited) {
      return;
    }
    let watchdog: NodeJS.Timeout | undefined;
    try {
      if (!expired) {
        await this.call({ kind: 'close' });
        return;
      }
      const cutoff = Promise.withResolvers<void>();
      watchdog = setTimeout(cutoff.resolve, shutdownLimitMs);
      const closed = this.call({ kind: 'close', expired });
      await Promise.race([closed, cutoff.promise]);
    } finally {
      clearTimeout(watchdog);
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
  receive({ kind: 'unowned', error: formatThrownDiagnostic(error) });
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
let history: Extract<Reply, { kind: 'configured' }>['history'];
let stopping = false;
function start(resume = false) {
  if (resume) host = new Host(environment);
  ready = host.call({ kind: resume ? 'resume' : 'discover', failed: history.failed }).then((reply) => {
    if (reply.kind !== 'plan') {
      throw Error('Expected catalog');
    }
    if (!resume) environment = reply.vars;
    return reply.plan;
  });
  return ready;
}
function executionFailure(e: unknown, started: boolean, begin: () => void): Outcome | { crashed: string } {
  if (!started) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('worker process exited unexpectedly') || msg.includes('Worker exited unexpectedly')) {
      return { crashed: msg.startsWith('Error: ') ? msg : `Error: ${msg}` };
    }
    begin();
  }
  return {
    status: 'failed',
    expectedStatus: 'passed',
    errors: [{ message: String(e), stack: e instanceof Error ? e.stack : undefined }],
    attachments: [],
    peakOverlap: 0,
  };
}
async function execute(
  attempt: Attempt,
  begin: () => void,
  stopped: () => boolean,
): Promise<Outcome | { invalid: string; missingTest?: boolean } | { crashed: string } | undefined> {
  let started = false;
  try {
    if (host.exited && !stopping) start(true);
    await ready;
    const target = await executionHost(attempt.id);
    if (stopped()) return;
    const reply = await target.call({ kind: 'attempt', attempt }, () => {
      started = true;
      begin();
    });
    if (reply.kind === 'cancelled') return;
    if (reply.kind === 'invalid') return { invalid: reply.message, missingTest: reply.missingTest };
    if (reply.kind !== 'result') throw Error('Expected outcome');
    return reply.outcome;
  } catch (e) {
    if (!started && stopped()) return;
    return executionFailure(e, started, begin);
  }
}
let worker = 0,
  attemptId = 0;
function retries(test: Group['tests'][number], result: Outcome) {
  if (result.noRetry) return 0;
  if (!test.rules) return test.retries;
  const matches = (re?: RegExp) =>
    !re || result.errors.some((e) => new RegExp(re).test(stripVTControlCharacters(e.message ?? e.value ?? '')));
  return Math.max(0, ...test.rules.filter((r) => matches(r.condition)).map((r) => r.count));
}
function unexpected(result: Outcome) {
  return result.status !== 'skipped' && result.status !== result.expectedStatus;
}
function halt(job: Group, stop: () => boolean, limit: number, count: number) {
  return stopping || stop() || (!job.cleanup && limit > 0 && count >= limit);
}
const projects = new Map<string, Plan['projects'][number]>();
const outputs = new Map<string, number>();
const ownedOutputs = new Set<string>();
const indices = new Map<number, { key: string; index: number }>();
function retrySlot(job: Group, workers: number) {
  for (let slot = 0; slot < workers; slot++) {
    if (indices.get(slot)?.key === job.workerKey) return slot;
  }
  return 0;
}
async function releaseSlot(slot: number) {
  indices.delete(slot);
  if (separate) {
    const workerEntry = isolated.get(slot);
    isolated.delete(slot);
    await workerEntry?.host.close().catch(workerError);
    return;
  }
  if (!host.exited) {
    await host.call({ kind: 'closeSlot', parallelIndex: slot }).catch(workerError);
  }
}
type RunGroup = Parameters<typeof schedule>[1];
function phaseDispatcher(strategy: Plan['retryStrategy'], groups: Group[], run: RunGroup): RunGroup {
  if (process.env.MILLWRIGHT_COORDINATOR_URL) return run;
  const remaining = new Map<string, number>();
  function adjust(job: Group, delta: number) {
    const count = (remaining.get(job.workerKey) ?? 0) + delta;
    remaining.set(job.workerKey, count);
    return count;
  }
  for (const job of groups) {
    if (strategy === 'isolated' || !job.tests.every(t => t.skip)) adjust(job, 1);
  }
  return async (job, slot, stop, defer) => {
    if (job.tests.every(t => t.skip)) return run(job, slot, stop, defer);
    const failures = await run(job, slot, stop, (retry, kind) => {
      adjust(retry, 1);
      defer(retry, kind);
    });
    const pending = adjust(job, -1);
    if (indices.get(slot)?.key === job.workerKey) {
      const compatible = [...indices.values()].filter(w => w.key === job.workerKey);
      if (compatible.length > pending) {
        if (strategy === 'isolated') indices.delete(slot);
        else await releaseSlot(slot);
      }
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
function reserveOutput(root: string, name: string) {
  const candidate = (suffix: string) => {
    const stem = Buffer.byteLength(name + suffix) > 255 ? shortTitle(name, 80) : name;
    return join(root, stem.toWellFormed() + suffix);
  };
  const base = candidate('');
  let path = base;
  while (outputs.has(path)) {
    const count = (outputs.get(base) ?? 0) + 1;
    outputs.set(base, count);
    path = candidate(`-${count}`);
  }
  outputs.set(path, 0);
  return path;
}
function identity(job: Group, i: number, parallelIndex: number, retry: number): Identity {
  const workerIndex = workerFor(job, parallelIndex);
  const { title, titlePath, tags, annotations, expectTimeout, location } = job.tests[i];
  const project = projects.get(job.project)!;
  const entry = job.file.replace(/\.(spec|test)\.([jt]sx?|[cm][jt]s)$/, '');
  const file = relative(project.testDir, entry).replaceAll(sep, '-');
  const name = [
    shortTitle(`${file}-${safeName(titlePath.slice(2).join(' '))}`, 60),
    safeName(job.project),
    retry ? `retry${retry}` : '',
    job.repeat ? `repeat${job.repeat}` : '',
  ]
    .filter(Boolean)
    .join('-');
  return {
    testId: job.tests[i].id,
    reportSteps: reporter?.reportSteps,
    reportTitles: reporter?.reportTitles,
    attemptId: ++attemptId,
    title,
    titlePath,
    tags,
    annotations,
    expectTimeout,
    project,
    ...location,
    repeatEachIndex: job.repeat,
    retry,
    workerIndex,
    parallelIndex,
    outputDir: reserveOutput(project.outputDir, name),
  };
}
function pendingTests(job: Group, first: number) {
  const pending = new Set(job.tests.slice(first));
  return (job.dispatch ?? job.tests).filter(test => pending.has(test));
}
function retryOrder(job: Group, index: number, outcome: Outcome) {
  const test = job.tests[index];
  const pending = pendingTests(job, index + 1);
  const blocked = new Set(outcome.blocked);
  const setup = pending.filter(t => blocked.has(t.index));
  const candidates = new Set([test, ...setup]);
  const serial = new Set([...candidates].map(t => t.serial).filter(id => id >= 0));
  const tail = pending.filter(t => !blocked.has(t.index) && serial.has(t.serial));
  for (const t of job.tests) if (serial.has(t.serial)) candidates.add(t);
  const remaining = pending.filter(t => !candidates.has(t));
  return { skipped: setup.concat(tail), remaining, candidates: [...candidates] };
}
function redispatch(job: Group, dispatch: Case[], key: string): Group {
  return { ...job, tests: dispatch.toSorted((a,b) => a.index - b.index), dispatch, key };
}
async function stopBeforeRun(): Promise<number> {
  if (signalExitCode === undefined) return new Promise<never>(() => {});
  await host.close().catch(workerError);
  flush();
  return signalExitCode;
}
async function run() {
  host = new Host();
  const config = await host.call({ kind: 'configure' });
  if (config.kind !== 'configured') throw Error('Expected runner configuration');
  quietMode = config.plan.quiet;
  history = config.history;
  const loaded = await loadReporters(config.plan.reporter);
  const started = performance.now();
  const checked = await preflight(config.plan);
  const artifacts = checked.errors || checked.list ? undefined : {
    historyFile: history.file, attempts: ownedOutputs, outputs: config.outputs,
    configured: checked.projects.map(p => p.outputDir),
  };
  const createReport = (plan: Plan) => report(plan, loaded, started, artifacts);
  const plan = await discover(checked, createReport);
  if (stopping) return stopBeforeRun();
  const active = new Set(plan.groups.map(group => group.project));
  for (const project of plan.projects) if (active.has(project.id)) config.outputs.add(project.outputDir);
  configureProjects(plan);
  const output = createReport(plan);
  if (plan.list && hostErrors) {
    flush();
    return 1;
  }
  reporter = output;
  output.start();
  flush();
  if (plan.list && !plan.errors) return output.finish(hostErrors ? 1 : 0);
  return runPlan(plan, output);
}
function configureProjects(plan: Plan) {
  if (plan.list && !plan.errors) return;
  for (const project of plan.projects) projects.set(project.id, project);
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
type StartupPhase = 'web server' | 'global setup' | 'load tests';
async function expire(plan: Plan, createReport: (plan: Plan) => ReturnType<typeof report>, phase: StartupPhase) {
  if (stopping) return;
  if (reporter) return terminate(1, 'timedout');
  stopping = true;
  await host.close(plan.globalTimeout).catch(workerError);
  reporter = createReport(plan);
  reporter.start();
  reporter.error({ message: `Timed out waiting ${plan.globalTimeout / 1000}s for the ${phase} to run` });
  flush();
  await Promise.allSettled([reporter.finish(1, 'timedout'), stopServices(), supervisor.close()]);
  process.exit(1);
}
async function preflight(plan: Plan): Promise<Plan> {
  if (plan.errors) return plan;
  try {
    await host.call({ kind: 'preflight' });
    return plan;
  } catch (error) {
    return { ...plan, errors: [error instanceof Error ? error : Error(String(error))] };
  }
}
function discoverErrors(phase: StartupPhase, error: unknown): Error[] {
  const err = error instanceof Error ? error : Error(String(error));
  const hasPrefix = /^(?:\w+Error|Error): /.test(err.message);
  const tagged = hasPrefix ? err : Object.assign(Error(`${err.name || 'Error'}: ${err.message}`), { stack: err.stack });
  return phase === 'load tests' && !err.message.startsWith('No tests found') ? [tagged, Error('Error: No tests found')] : [tagged];
}
async function discover(plan: Plan, createReport: (plan: Plan) => ReturnType<typeof report>): Promise<Plan> {
  if (plan.errors) return plan;
  let phase: StartupPhase = 'web server';
  try {
    const vars = {};
    if (!plan.list) {
      if (plan.globalTimeout) setTimeout(() => void expire(plan, createReport, phase), plan.globalTimeout).unref();
      for (const server of [plan.webServer ?? []].flat()) await service(server, plan, vars);
    }
    phase = 'global setup';
    await host.call({ kind: 'setup', vars });
    phase = 'load tests';
    return stopping ? plan : await start();
  } catch (error) {
    return { ...plan, errors: discoverErrors(phase, error) };
  }
}
async function runPlan(plan: Plan, output: Awaited<ReturnType<typeof report>>) {
  if (plan.errors) {
    for (const error of plan.errors) output.error(formatThrownDiagnostic(error, true));
    await host.close().catch(workerError);
    return output.finish(1);
  }
  let failures = 0;
  function countFailure(job: Group) {
    failures++;
    if (job.cleanup || failures !== plan.maxFailures) return;
    const targets = separate ? [...isolated.values()].map(worker => worker.host) : [host];
    for (const target of targets) {
      if (!target.exited) void target.call({ kind: 'interrupt', through: attemptId }).catch(workerError);
    }
    output.error({ message: `Testing stopped early after ${failures} maximum allowed failures.` });
  }
  const attempts = new WeakMap<Case, number>();
  const ariaUpdates: AriaInlineUpdate[] = [];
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
    const unreported = pendingTests(job, first);
    const serial = job.tests[first].serial;
    const prefix = job.tests.slice(0,first).filter(t => serial >= 0 && t.serial === serial);
    const candidates = unreported.concat(prefix);
    const test = unreported[0];
    const id = identity({ ...job, tests: unreported }, 0, -1, retryOf(test));
    attempts.set(test, id.retry + 1);
    output.begin(id, test);
    output.end(id, outcome);
    const failed = id.retry >= retries(test, outcome) && unresolved(output.tests.get(test)!);
    if (failed) countFailure(job);
    const count = Number(failed) + skipSiblings(job, unreported.slice(1), stop);
    if (halt(job, stop, plan.maxFailures, failures)) return count;
    const dispatch = candidates.filter(test => retryOf(test) <= retries(test, outcome));
    if (!dispatch.length) return count;
    const next = redispatch(job, dispatch, `${job.key}:load:${retry}`);
    if (plan.retryStrategy === 'immediate') return count + await group(next, slot, stop, defer);
    defer(next);
    return count;
  }
  function skipSiblings(job: Group, tests: Case[], stop: () => boolean) {
    let count = 0;
    const reporting = { ...job, tests };
    for (const [index, test] of tests.entries()) {
      if (halt(job, stop, plan.maxFailures, failures)) break;
      const id = identity(reporting, index, -1, retryOf(test));
      attempts.set(test, id.retry + 1);
      output.begin(id, test);
      output.end(id, { status: 'skipped', expectedStatus: 'passed', errors: [], attachments: [], peakOverlap: 0 });
      if (id.retry >= test.retries && unresolved(output.tests.get(test)!)) {
        countFailure(job);
        count++;
      }
    }
    return count;
  }
  function finishNormalOutcome(id: Identity, test: Case, outcome: Outcome, slot: number) {
    attempts.set(test, id.retry + 1);
    if (outcome.ariaUpdates) ariaUpdates.push(...outcome.ariaUpdates);
    output.end(id, outcome);
    if (outcome.mustRestart) indices.delete(slot);
  }
  function endCapped(id: Identity, outcome: Outcome | { invalid: string; missingTest?: boolean } | { crashed: string }) {
    if (!('invalid' in outcome) && !('crashed' in outcome)) {
      output.end(id, { ...outcome, status: 'interrupted', errors: [] });
    }
  }
  function groupTask(job: Group, i: number, id: Identity): Attempt {
    const test = job.tests[i];
    const serialSpecs = !i && test.serial >= 0
      ? job.tests.filter(t => t.serial === test.serial).map(t => ({ index: t.index, titlePath: t.titlePath }))
      : undefined;
    return {
      id,
      test,
      entry: job.file,
      next: job.tests[i + 1]?.index ?? -1,
      selected: i ? undefined : job.tests.map(t => t.index),
      serialSpecs,
    };
  }
  async function runGroup(job: Group, slot: number, stop: () => boolean, defer: Enqueue): Promise<number> {
    const capped = () => !job.cleanup && plan.maxFailures > 0 && failures >= plan.maxFailures;
    let totalFailures = 0;
    for (const [i, test] of job.tests.entries()) {
      if (halt(job, stop, plan.maxFailures, failures)) return totalFailures;
      const id = identity(job, i, slot, retryOf(test));
      const outcome = await execute(groupTask(job, i, id), () => output.begin(id, test), capped);
      if (!outcome) return totalFailures;
      if (capped()) {
        endCapped(id, outcome);
        return totalFailures;
      }
      if ('crashed' in outcome) return totalFailures + await failedLoad(job, i, outcome.crashed, id.retry, slot, stop, defer);
      if ('invalid' in outcome) {
        if (!outcome.missingTest) return totalFailures + await failedLoad(job, i, outcome.invalid, id.retry, slot, stop, defer);
        totalFailures += recordInvalidTest(job, i, id, test, outcome.invalid);
        continue;
      }
      finishNormalOutcome(id, test, outcome, slot);
      if (unexpected(outcome)) return totalFailures + failedAttempt(job, i, outcome, slot, stop, defer);
    }
    return totalFailures;
  }
  function recordInvalidTest(job: Group, _i: number, id: Identity, test: Case, message: string) {
    attempts.set(test, id.retry + 1);
    output.begin(id, test);
    output.end(id, {
      status: 'failed',
      expectedStatus: 'passed',
      errors: [{ message, stack: message }],
      attachments: [],
      peakOverlap: 0,
    });
    countFailure(job);
    return 1;
  }
  function failedAttempt(job: Group, index: number, outcome: Outcome, slot: number,
    stop: () => boolean, defer: Enqueue) {
    indices.delete(slot);
    const test = job.tests[index];
    let count = Number(retryOf(test) > retries(test, outcome) && unresolved(output.tests.get(test)!));
    if (count) countFailure(job);
    if (halt(job, stop, plan.maxFailures, failures)) return count;
    const { skipped, remaining, candidates } = retryOrder(job, index, outcome);
    count += skipSiblings(job, skipped, stop);
    if (halt(job, stop, plan.maxFailures, failures)) return count;
    const retry = candidates.filter(t => retryOf(t) <= retries(t, outcome));
    if (plan.retryStrategy === 'immediate') remaining.push(...retry);
    else if (retry.length) defer(redispatch(job, retry, `${job.key}:retry:${test.index}:${retryOf(test)}`));
    if (remaining.length) defer(redispatch(job, remaining, job.key), 'remaining');
    return count;
  }
  await phases(plan, group, output.tests);
  if (stopping) {
    await closeWorkers();
    await host.close().catch(workerError);
    finishing = true;
    await output.finish(1, 'interrupted');
    return signalExitCode ?? 1;
  }
  await host.close();
  applyAriaInlineUpdates(ariaUpdates, plan.configDir, plan.outputDir, plan.updateSourceMethod);
  const tests = output.suite.allTests();
  const failed = runFailed(plan, tests, failures);
  finishing = true;
  return output.finish(Number(failed));
}
function runFailed(plan: Plan, tests: Test[], failures: number) {
  if (plan.maxFailures && failures >= plan.maxFailures) {
    for (const test of tests) if (!test.results.length) test.block();
  }
  return failures > 0 || hostErrors > 0 ||
    tests.some(test => unresolved(test) || (plan.failOnFlakyTests && test.outcome() === 'flaky'));
}
function unresolved(test: Test) {
  return test.results.length > 0 && !test.ok();
}
function checkPhase(groups: Group[], tests: ReadonlyMap<Case, Test>, failed: Set<string>) {
  for (const g of groups) {
    if (hostErrors || g.tests.some(t => unresolved(tests.get(t)!))) failed.add(g.project);
  }
}
async function phases(plan: Plan, group: RunGroup, tests: ReadonlyMap<Case, Test>) {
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
      for (const test of job.tests) tests.get(test)!.block();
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
      checkPhase(groups, tests, failed);
    }
  }
}
async function shutdown() {
  stopScheduler();
  try {
    if (!stopping) {
      await closeWorkers();
      await host?.close();
    }
  } finally {
    flush();
    await stopServices();
    await supervisor.close();
  }
}
let sigintAt = 0;
let signalExitCode: number | undefined;
let finishing = false;
function interruptHosts() {
  const targets = separate ? [host, ...[...isolated.values()].map(w => w.host)] : [host];
  for (const target of targets) {
    if (target && !target.exited) {
      void target.call({ kind: 'interrupt', through: attemptId }).catch(() => {});
    }
  }
}
function forceTerminate(code: number, status: 'timedout' | 'interrupted' = 'interrupted', raiseSignal = false) {
  stopping = true;
  flush();
  stopScheduler();
  const tasks: Promise<unknown>[] = [
    stopServices(),
    Promise.resolve(host?.thread.terminate()),
    ...[...isolated.values()].map(w => w.host.thread.terminate()),
    supervisor.close(),
  ];
  if (!raiseSignal && !finishing && reporter) {
    finishing = true;
    tasks.push(reporter.finish(1, status));
  }
  void Promise.allSettled(tasks).then(() => {
    if (raiseSignal) {
      process.removeListener('SIGINT', onSigint);
      process.kill(process.pid, 'SIGINT');
      return;
    }
    process.exit(code);
  });
}
function terminate(code: number, status: 'timedout' | 'interrupted' = 'interrupted') {
  if (status === 'timedout' || code === 143) {
    if (stopping) return;
    forceTerminate(code, status);
    return;
  }
  if (stopping) {
    if (code === 130 && performance.now() - sigintAt < 1000) return;
    forceTerminate(code, status, finishing && code === 130);
    return;
  }
  sigintAt = performance.now();
  signalExitCode = code;
  stopping = true;
  stopScheduler();
  interruptHosts();
}
const onSigint = () => terminate(130);
process.on('SIGINT', onSigint);
process.on('SIGTERM', () => terminate(143));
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
