#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { report } from './report.ts';
import { label, catalog, type Event } from './results.ts';
import { Supervisor, type Launch } from './engine.ts';
import { schedule, stopScheduler } from './scheduler.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';

const supervisor = new Supervisor();
let hostErrors = 0;
let reporter: Awaited<ReturnType<typeof report>> | undefined;
const pendingEvents: Event[] = [];
type HostMessage =
  { seq: number; result: Reply; error?: Error } | { launch: Launch } | { unowned: Error } | { event: Event };
class Host {
  thread = new Worker(new URL('./host.ts', import.meta.url), { stdout: true, argv: process.argv.slice(2) });
  seq = 0;
  pending = new Map<number, PromiseWithResolvers<Reply>>();
  exited = false;
  constructor() {
    if (process.argv.includes('--quiet')) {
      this.thread.stdout.resume();
    } else {
      this.thread.stdout.pipe(process.stderr, { end: false });
    }
    this.thread.on('message', (message: HostMessage) => {
      if ('event' in message) {
        if (reporter) {
          reporter.event(message.event);
        } else {
          pendingEvents.push(message.event);
        }
        return;
      }
      if ('launch' in message) {
        void supervisor.serve(message.launch);
        return;
      }
      if ('unowned' in message) {
        hostErrors++;
        reporter?.error({ message: message.unowned.message, stack: message.unowned.stack });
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
    this.exited = true;
    for (const p of this.pending.values()) {
      p.reject(e);
    }
    this.pending.clear();
  }
  call(request: Request) {
    if (this.exited) {
      throw Error('Worker exited unexpectedly');
    }
    const seq = ++this.seq;
    const pending = Promise.withResolvers<Reply>();
    this.pending.set(seq, pending);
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
async function execute(attempt: Attempt): Promise<Outcome> {
  try {
    if (host.exited && !stopping) {
      start(true);
    }
    await ready;
    const reply = await host.call({ kind: 'attempt', attempt });
    if (reply.kind !== 'result') {
      throw Error('Expected outcome');
    }
    return reply.outcome;
  } catch (e) {
    return {
      status: 'failed',
      expectedStatus: 'passed',
      errors: [{ message: String(e), stack: e instanceof Error ? e.stack : undefined }],
      attachments: [],
      peakOverlap: 0,
    };
  }
}
let worker = 0;
async function attemptResult(blocked: boolean, attempt: Attempt): Promise<Outcome> {
  if (blocked) {
    return { status: 'skipped', expectedStatus: 'passed', errors: [], attachments: [], peakOverlap: 0 };
  }
  return execute(attempt);
}
function unexpected(result: Outcome) {
  return result.status !== 'skipped' && result.status !== result.expectedStatus;
}
function reached(limit: number, count: number) {
  return limit > 0 && count >= limit;
}
function nextIndex(group: Group, i: number) {
  return group.tests[i + 1]?.index ?? -1;
}
const indices = new Map<number, number>();
function identity(plan: Plan, job: Group, i: number, parallelIndex: number, retry: number): Identity {
  const workerIndex = indices.get(parallelIndex) ?? worker++;
  indices.set(parallelIndex, workerIndex);
  const { title, titlePath, tags, annotations, expectTimeout, index } = job.tests[i];
  const outputDir = join(
    plan.outputDir,
    `.playwright-artifacts-${workerIndex}`,
    `test-${plan.groups.indexOf(job)}-${index}-retry-${retry}`,
  );
  return {
    title,
    titlePath,
    tags,
    annotations,
    expectTimeout,
    project: { name: job.project, outputDir: plan.outputDir },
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
async function run() {
  const plan = await start();
  if (plan.list && !plan.error) {
    const tests = catalog(plan).suite.allTests();
    console.log('Listing tests:');
    for (const test of tests) {
      console.log(`  ${label(test)}`);
    }
    const files = new Set(tests.map((t) => t.location.file)).size;
    console.log(
      `Total: ${tests.length} test${tests.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`,
    );
    return 0;
  }
  const output = (reporter = await report(plan));
  pendingEvents.splice(0).forEach(output.event);
  if (plan.error) {
    output.error({
      message: plan.error.message,
      stack: plan.error.message.startsWith('No tests found') ? String(plan.error) : plan.error.stack,
    });
    return output.finish(1);
  }
  if (plan.globalTimeout) {
    setTimeout(() => terminate(1), plan.globalTimeout).unref();
  }
  let failures = 0;
  async function group(job: Group, slot: number, stop: () => boolean) {
    let count = 0;
    for (let start = 0; start < job.tests.length;) {
      const end = segment(job, start);
      for (let retry = 0; ; retry++) {
        let limit: number | undefined;
        for (let i = start; i <= end; i++) {
          if (stop() || reached(plan.maxFailures, failures)) {
            return count;
          }
          const test = job.tests[i];
          const id = identity(plan, job, i, slot, retry);
          output.begin(id, test);
          const outcome = await attemptResult(limit !== undefined, { id, test, next: nextIndex(job, i) });
          output.end(id, outcome);
          if (unexpected(outcome)) {
            limit = test.retries;
          }
        }
        if (limit === undefined) {
          if (retry && plan.failOnFlakyTests) {
            failures++;
            count++;
          }
          break;
        }
        indices.delete(slot);
        if (retry >= limit) {
          failures++;
          count++;
          break;
        }
      }
      start = end + 1;
    }
    return count;
  }
  const failed = new Set<string>();
  for (const groups of Map.groupBy(plan.groups, (g) => g.phase).values()) {
    const job = groups[0];
    if (job.dependencies.some((d) => failed.has(d))) {
      failed.add(job.project);
      continue;
    }
    if (await schedule({ ...plan, groups }, group)) {
      failed.add(job.project);
    }
  }
  await host.close();
  failures += hostErrors;
  return output.finish(failures);
}
async function shutdown() {
  stopScheduler();
  try {
    await host?.close();
  } finally {
    await supervisor.close();
  }
}
function terminate(code: number) {
  stopping = true;
  stopScheduler();
  void Promise.allSettled([host?.thread.terminate(), supervisor.close(), reporter?.finish(1, true)]).then(
    () => process.exit(code),
  );
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => terminate(signal === 'SIGINT' ? 130 : 143));
}
const args = process.argv.slice(2);
if (args.includes('--debug') || args.includes('--ui')) {
  process.exitCode = spawnSync('npx', ['playwright', 'test', ...args], { stdio: 'inherit' }).status ?? 1;
} else {
  process.exitCode = await run()
    .finally(shutdown)
    .catch((error) => {
      console.error(error);
      return 1;
    });
}
