import { flags } from './flags.ts';
import { shadow } from './shadow.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { hostname } from 'node:os';
import { appendFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Group, Plan } from './plan.ts';

const env = process.env;
type Command = 'init' | 'dispatch' | 'complete' | 'stats' | 'sample' | 'quit';
type Reply = {
  ok: boolean;
  target_workers?: number;
  violations?: number;
  active?: number;
  dispatches?: number;
  completions?: number;
};
function valid(cmd: Command, r: Reply, max: number) {
  if (r.ok !== true) {
    return false;
  }
  if (cmd === 'complete' || cmd === 'quit') {
    return Object.keys(r).length === 1;
  }
  const n = r.target_workers;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > max) {
    return false;
  }
  if (cmd === 'stats') {
    return r.violations === 0 && r.active === 0 && r.dispatches === r.completions;
  }
  return true;
}
class Admission {
  curve: string[] = [];
  child = spawn(env.MILLWRIGHT_SCHED || 'millwright-sched', [], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: flags.includes('--pack-renderers') ? { ...env, MW_PACK_RENDERERS: '1' } : env,
  });
  replies = createInterface({ input: this.child.stdout });
  queue: { cmd: Command; pending: PromiseWithResolvers<void> }[] = [];
  target = 1;
  failure: Error | null = null;
  constructor(max: number) {
    this.child.once('error', (e) => this.fail(e));
    this.child.stdin.on('error', (e) => this.fail(e));
    this.replies.on('close', () => this.fail(Error('Scheduler closed')));
    this.replies.on('line', (line) => {
      try {
        const reply: Reply = JSON.parse(line);
        const first = this.queue[0];
        if (!first || !valid(first.cmd, reply, max)) {
          throw Error(line);
        }
        this.target = reply.target_workers ?? this.target;
        if (!usesBenchmarkPolicy()) shadow?.limit(this.target);
        if (env.MW_RESULT && ['init', 'sample', 'stats'].includes(first.cmd)) {
          this.curve.push(JSON.stringify({ at: Date.now(), cmd: first.cmd, ...reply }));
        }
        this.queue.shift();
        first.pending.resolve();
      } catch (e) {
        this.fail(Error(`Invalid scheduler reply: ${line}`, { cause: e }));
      }
    });
  }
  fail(error: Error) {
    this.failure = error;
    this.child.kill();
    for (const { pending } of this.queue.splice(0)) {
      pending.reject(error);
    }
  }
  async send(cmd: Command, data: object = {}) {
    if (this.failure) {
      throw this.failure;
    }
    const pending = Promise.withResolvers<void>();
    this.queue.push({ cmd, pending });
    const timer = setTimeout(() => this.fail(Error(`Scheduler timed out: ${cmd}`)), 10000);
    this.child.stdin.write(JSON.stringify({ cmd, ...data }) + '\n');
    try {
      await pending.promise;
    } finally {
      clearTimeout(timer);
    }
  }
}
type Claim = { action: 'done' | 'wait' | 'stop' } | { action: 'run'; group_key: string; lease_id: number };
type Acknowledgment = { accepted: boolean; stop: boolean };
type BenchmarkPolicy = {
  target: number;
  full(): boolean;
  reserve(ready: Map<string, Group>): Group | undefined;
  complete(group: Group, success: boolean): void;
  sample(): void;
  finish(): void;
};
function usesBenchmarkPolicy() {
  return env.MW_SUITE === 'joint' && ['J', 'F', 'H'].includes(env.ARM ?? '');
}
async function benchmarkPolicy(plan: Plan): Promise<BenchmarkPolicy | undefined> {
  if (!usesBenchmarkPolicy()) return;
  if (env.MILLWRIGHT_COORDINATOR_URL || flags.includes('--adaptive')) {
    throw Error('Joint benchmark requires local scheduling without AIMD');
  }
  const adapter = new URL('../../../millwright-runner/bench/joint.mjs', import.meta.url);
  return (await import(adapter.href)).createPolicy(plan, env);
}
class Queue {
  groups: Map<string, Group>;
  url = env.MILLWRIGHT_COORDINATOR_URL?.replace(/\/+$/, '');
  leases = new Set<number>();
  timer?: NodeJS.Timeout;
  runner = env.MILLWRIGHT_RUNNER_ID || `${hostname()}-${process.pid}`;
  stopped = false;
  constructor(groups: Group[]) {
    this.groups = new Map(groups.map((g) => [g.key, g]));
  }
  async post<T>(route: string, data: object): Promise<T> {
    const run = encodeURIComponent(env.MILLWRIGHT_RUN_ID || 'default');
    const response = await fetch(`${this.url}/v1/runs/${run}/${route}`, {
      method: 'POST',
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.MILLWRIGHT_COORD_TOKEN ?? ''}`,
      },
    });
    if (!response.ok) {
      throw Error(`${route}: ${await response.text()}`);
    }
    return response.json();
  }
  async register(max_failures: number) {
    if (!this.url) {
      return;
    }
    const groups = [...this.groups.values()].map((g) => ({
      key: g.key,
      estimated_ms: g.tests.length * 500,
      worker_hash: g.key.split('#')[0],
    }));
    await this.post('register', { groups, max_failures });
  }
  async claim(policy?: BenchmarkPolicy) {
    if (!this.url) {
      const group = policy ? policy.reserve(this.groups) : this.groups.values().next().value;
      if (group) {
        this.groups.delete(group.key);
        return { group, id: 0 };
      }
      return null;
    }
    while (!this.stopped) {
      const claim = await this.post<Claim>('claim', {
        runner_id: this.runner,
        preferred_worker_hashes: [],
        wait_for_reclaim: true,
      });
      if (claim.action === 'stop') {
        this.stopped = true;
        return null;
      }
      if (claim.action === 'done') {
        return null;
      }
      if (claim.action === 'wait') {
        await delay(100);
        continue;
      }
      if (claim.action !== 'run') {
        throw Error('Invalid claim');
      }
      const group = this.groups.get(claim.group_key);
      if (!group) {
        throw Error(`Unknown lease: ${claim.group_key}`);
      }
      return { group, id: claim.lease_id };
    }
    return null;
  }
  async execute(group: Group, id: number, run: () => Promise<number>) {
    if (!this.url) {
      return run();
    }
    const start = Date.now();
    const runner_id = this.runner;
    const lease = { runner_id, lease_id: id, group_key: group.key };
    this.leases.add(id);
    this.timer ??= setInterval(() => {
      this.post<Acknowledgment>('heartbeat', { runner_id, lease_ids: [...this.leases] })
        .then((r) => {
          this.stopped ||= r.stop;
        })
        .catch(console.error);
    }, 5000);
    try {
      const failed_count = await run();
      const reply = await this.post<Acknowledgment>('complete', {
        ...lease,
        duration_ms: Date.now() - start,
        failed_count,
      });
      if (!reply.accepted) {
        throw Error(`Completion rejected: ${group.key}`);
      }
      this.stopped ||= reply.stop;
      return failed_count;
    } catch (e) {
      await this.post('release', lease);
      throw e;
    } finally {
      this.leases.delete(id);
      if (!this.leases.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    }
  }
}
let scheduler: Admission | undefined;
let stopping = false;
export function stopScheduler() {
  stopping = true;
  scheduler?.child.kill('SIGKILL');
}
export async function schedule(
  plan: Plan,
  run: (group: Group, slot: number, stop: () => boolean, defer: (retry: Group) => void) => Promise<number>,
) {
  const policy = await benchmarkPolicy(plan);
  const queue = new Queue(plan.groups);
  await queue.register(plan.maxFailures);
  const adaptive = flags.includes('--adaptive');
  const gate = (scheduler = adaptive || env.MILLWRIGHT_SCHED ? new Admission(plan.workers) : undefined);
  let failures = 0;
  let active = 0;
  let claiming = 0;
  let drained = false;
  let change = Promise.withResolvers<void>();
  function wake() {
    change.resolve();
    change = Promise.withResolvers<void>();
  }
  function blocked(slot: number) {
    if (policy) return policy.full();
    return adaptive && gate && (slot >= gate.target || active + claiming >= gate.target);
  }
  async function loop(slot: number) {
    while (!stopping && !queue.stopped && !drained) {
      if (blocked(slot)) {
        await change.promise;
        continue;
      }
      let lease;
      claiming++;
      try {
        lease = await queue.claim(policy);
      } finally {
        claiming--;
      }
      if (!lease) {
        if (!queue.url && active > 0) {
          await change.promise;
          continue;
        }
        drained = true;
        wake();
        return;
      }
      const { group, id } = lease;
      let success = false;
      active++;
      const count = await queue
        .execute(group, id, async () => {
          const start = performance.now();
          await gate?.send('dispatch', { slot, job: group.key });
          try {
            const pending = [group];
            const defer = (retry: Group) => {
              if (queue.url) pending.push(retry);
              else {
                queue.groups.set(retry.key, retry);
                wake();
              }
            };
            let failed = 0;
            for (const job of pending)
              failed += await run(job, slot, () => stopping || (!!queue.url && queue.stopped), defer);
            success = failed === 0;
            return failed;
          } finally {
            await gate?.send('complete', { slot, duration_ms: performance.now() - start });
          }
        })
        .finally(() => {
          active--;
          policy?.complete(group, success);
          if (queue.url || queue.groups.size || !active) wake();
        });
      failures += count;
      if (plan.maxFailures && failures >= plan.maxFailures) {
        queue.stopped = true;
        wake();
      }
    }
  }
  let sampling: Promise<void> | undefined;
  function sample() {
    if (!gate || sampling) return;
    const target = gate.target;
    sampling = gate
      .send('sample')
      .then(
        () => {
          if (gate.target > target && (queue.url || queue.groups.size)) wake();
        },
        () => {
          queue.stopped = true;
          wake();
        },
      )
      .finally(() => {
        sampling = undefined;
      });
  }
  let timer: NodeJS.Timeout | undefined;
  let sensorError: unknown;
  function beginSampling() {
    if (policy) {
      shadow?.limit(policy.target);
      timer = setInterval(() => {
        try {
          policy.sample();
          shadow?.limit(policy.target);
        } catch (error) {
          sensorError = error;
          queue.stopped = true;
          clearInterval(timer);
        }
        wake();
      }, 1000);
    }
    if (adaptive) timer = setInterval(sample, 250);
  }
  async function finish() {
    await sampling;
    if (sensorError) throw sensorError;
    await gate?.send('stats');
    await gate?.send('quit');
    policy?.finish();
    if (env.MW_RESULT && gate?.curve.length)
      await appendFile(env.MW_RESULT + '.aimd', gate.curve.join('\n') + '\n');
  }
  try {
    await gate?.send('init', { workers: plan.workers });
    beginSampling();
    await Promise.all(Array.from({ length: plan.workers }, (_, slot) => loop(slot)));
    clearInterval(timer);
    await finish();
    return failures;
  } finally {
    queue.stopped = true;
    wake();
    clearInterval(timer);
    gate?.child.stdin.end();
    gate?.child.kill('SIGKILL');
  }
}
