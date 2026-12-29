#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { report } from './report.ts';
import { schedule } from './scheduler.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';

class Host {
  thread = new Worker(new URL('./host.ts', import.meta.url), { argv: process.argv.slice(2) });
  seq = 0;
  pending = new Map<number, PromiseWithResolvers<Reply>>();
  exited = false;
  constructor() {
    this.thread.on('message', ({ seq, result, error }: { seq: number; result: Reply; error?: Error }) => {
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
      await this.thread.terminate();
    }
  }
}
let host: Host;
let ready: Promise<Plan>;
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
    const reply = await host.call({ kind: 'attempt', attempt });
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
async function run() {
  const plan = await start();
  const reporter = await report(plan);
  async function group(job: Group, parallelIndex: number) {
    const { file, tests, serial } = job;
    let failures = 0;
    let retry = 0;
    let workerIndex = worker++;
    let blocked = false;
    for (let i = 0; i < tests.length; i++) {
      const test = tests[i];
      const outputDir = join(
        plan.outputDir,
        `.playwright-artifacts-${workerIndex}`,
        `test-${test.index}-retry-${retry}`,
      );
      const id: Identity = { title: test.title, file, retry, workerIndex, parallelIndex, outputDir };
      reporter.begin(id);
      const outcome = await attemptResult(blocked, { id, test, next: nextIndex(job, i) });
      reporter.end(id, outcome);
      const failed = unexpected(outcome);
      blocked ||= serial && failed;
      if (blocked && i + 1 < tests.length) {
        continue;
      }
      if (failed || blocked) {
        workerIndex = worker++;
        if (retry < test.retries) {
          retry++;
          i = serial ? -1 : i - 1;
          blocked = false;
          continue;
        }
        failures++;
        if (reached(plan.maxFailures, failures)) {
          break;
        }
      }
      if (!serial) {
        retry = 0;
      }
    }
    return failures;
  }
  const failures = await schedule(plan, group);
  await reporter.finish(failures);
  return failures ? 1 : 0;
}
const args = process.argv.slice(2);
if (args.includes('--debug') || args.includes('--ui')) {
  process.exitCode = spawnSync('npx', ['playwright', 'test', ...args], { stdio: 'inherit' }).status ?? 1;
} else {
  process.exitCode = await run().finally(() => host.close());
}
