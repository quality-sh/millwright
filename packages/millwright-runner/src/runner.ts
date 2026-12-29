#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { report } from './report.ts';
import { Supervisor, type Launch } from './engine.ts';
import { schedule, stopScheduler } from './scheduler.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';

const supervisor = new Supervisor();
class Host {
  thread = new Worker(new URL('./host.ts', import.meta.url), { stdout: true, argv: process.argv.slice(2) });
  seq = 0;
  pending = new Map<number, PromiseWithResolvers<Reply>>();
  exited = false;
  constructor() {
    this.thread.stdout.pipe(process.stderr, { end: false });
    this.thread.on(
      'message',
      ({ seq, result, error, launch }: { seq: number; result: Reply; error?: Error; launch?: Launch }) => {
        if (launch) {
          void supervisor.serve(launch);
          return;
        }
        const call = this.pending.get(seq);
        this.pending.delete(seq);
        if (error) {
          call?.reject(error);
        } else {
          call?.resolve(result);
        }
      },
    );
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
const replacements = new Map<number, Host>();
const retired = new Set<number>();
async function recycle(slot: number) {
  retired.add(slot);
  const old = replacements.get(slot);
  replacements.delete(slot);
  await old?.close();
}
async function owner(slot: number) {
  if (!retired.has(slot)) {
    return host;
  }
  let thread = replacements.get(slot);
  if (!thread || thread.exited) {
    thread = new Host();
    replacements.set(slot, thread);
    await thread.call({ kind: 'resume' });
  }
  return thread;
}
async function closeHosts() {
  await Promise.all([...replacements.values()].map((r) => r.close()));
  await host?.close();
}

function start() {
  host = new Host();
  ready = host.call({ kind: 'discover' }).then((reply) => {
    if (reply.kind !== 'plan') {
      throw Error('Expected catalog');
    }
    return reply.plan;
  });
  return ready;
}
async function execute(attempt: Attempt): Promise<Outcome> {
  try {
    if (host.exited) {
      start();
    }
    await ready;
    const target = await owner(attempt.id.parallelIndex);
    const reply = await target.call({ kind: 'attempt', attempt });
    if (reply.kind !== 'result') {
      throw Error('Expected outcome');
    }
    return reply.outcome;
  } catch (e) {
    return {
      status: 'failed',
      expectedStatus: 'passed',
      errors: [{ message: String(e) }],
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
  if (plan.list) {
    for (const job of plan.groups) {
      for (const t of job.tests) {
        console.log(t.titlePath.join(' › '));
      }
    }
    return 0;
  }
  const reporter = await report(plan);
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
          reporter.begin(id);
          const outcome = await attemptResult(limit !== undefined, { id, test, next: nextIndex(job, i) });
          reporter.end(id, outcome);
          if (unexpected(outcome)) {
            limit = test.retries;
          }
        }
        if (limit === undefined) {
          break;
        }
        indices.delete(slot);
        await recycle(slot);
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
  await closeHosts();
  await reporter.finish(failures);
  return failures ? 1 : 0;
}
async function shutdown() {
  stopScheduler();
  try {
    await closeHosts();
  } finally {
    await supervisor.close();
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopScheduler();
    void Promise.allSettled([host?.thread.terminate(), supervisor.close()]).then(() =>
      process.exit(signal === 'SIGINT' ? 130 : 143),
    );
  });
}
const args = process.argv.slice(2);
if (args.includes('--debug') || args.includes('--ui')) {
  process.exitCode = spawnSync('npx', ['playwright', 'test', ...args], { stdio: 'inherit' }).status ?? 1;
} else {
  process.exitCode = await run().finally(shutdown);
}
