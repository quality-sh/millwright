import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { hostname } from 'node:os';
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
  child = spawn(env.MILLWRIGHT_SCHED || 'millwright-sched', [], { stdio: ['pipe', 'pipe', 'inherit'] });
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
type Claim = { action: 'done' | 'wait' } | { action: 'run'; group_key: string; lease_id: number };
type Acknowledgment = { accepted: boolean; stop: boolean };
class Queue {
  groups: Map<string, Group>;
  url = env.MILLWRIGHT_COORDINATOR_URL;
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
  async claim() {
    if (!this.url) {
      const group = this.groups.values().next().value;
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
        wait_for_reclaim: false,
      });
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
    const timer = setInterval(() => {
      this.post<Acknowledgment>('heartbeat', { runner_id, lease_ids: [id] })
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
      clearInterval(timer);
    }
  }
}
export async function schedule(plan: Plan, run: (group: Group, slot: number) => Promise<number>) {
  const queue = new Queue(plan.groups);
  await queue.register(plan.maxFailures);
  const gate = new Admission(plan.workers);
  let failures = 0;
  const adaptive = process.argv.includes('--adaptive');
  async function loop(slot: number) {
    while (!queue.stopped) {
      if (adaptive && slot >= gate.target) {
        await delay(50);
        continue;
      }
      const lease = await queue.claim();
      if (!lease) {
        queue.stopped = true;
        return;
      }
      const { group, id } = lease;
      const start = performance.now();
      await gate.send('dispatch', { slot, job: group.key });
      const count = await queue.execute(group, id, () => run(group, slot));
      failures += count;
      await gate.send('complete', { slot, duration_ms: performance.now() - start });
      if (plan.maxFailures && failures >= plan.maxFailures) {
        queue.stopped = true;
      }
    }
  }
  const timer = setInterval(() => {
    if (adaptive) {
      gate.send('sample').catch(() => {
        queue.stopped = true;
      });
    }
  }, 250);
  try {
    await gate.send('init', { workers: plan.workers });
    await Promise.all(Array.from({ length: plan.workers }, (_, slot) => loop(slot)));
    clearInterval(timer);
    await gate.send('stats');
    await gate.send('quit');
    return failures;
  } finally {
    queue.stopped = true;
    clearInterval(timer);
    gate.child.stdin.end();
  }
}
