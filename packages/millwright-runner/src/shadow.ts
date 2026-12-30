import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import type { Identity, Status } from './dsl.ts';

type Counts = Record<string, number>;
type Point = { at: number; area: number; passed: number };
const windowMs = 5000;

function rate(a: Point, b: Point) {
  const ms = b.at - a.at;
  return {
    mean_active: (b.area - a.area) / ms,
    passes_s: ((b.passed - a.passed) * 1000) / ms,
  };
}

export class Progress {
  history: Point[] = [];
  active = 0;
  at = 0;
  area = 0;
  occupy(at: number, active: number) {
    this.area += (at - this.at) * this.active;
    this.at = at;
    this.active = active;
  }
  sample(at: number, active: number, passed: number) {
    this.occupy(at, active);
    const point = { at, area: this.area, passed };
    const middle = this.history.findLast((p) => p.at <= at - windowMs);
    const start = middle && this.history.findLast((p) => p.at <= middle.at - windowMs);
    if (start) this.history.splice(0, this.history.indexOf(start));
    this.history.push(point);
    const current = middle && rate(middle, point);
    const previous = start && middle && rate(start, middle);
    let marginal = null;
    if (current && previous && current.mean_active && previous.mean_active) {
      const change = current.mean_active - previous.mean_active;
      if (Math.abs(change) >= 0.5) marginal = (current.passes_s - previous.passes_s) / change;
    }
    return { ...current, marginal };
  }
}

export async function cgroup(path: string) {
  const counters: Counts = {};
  const files = ['cpu.pressure', 'memory.pressure', 'io.pressure', 'cpu.stat', 'cpu.max', 'memory.events'];
  await Promise.all(
    files.map(async (file) => {
      const text = await readFile(join(path, file), 'utf8').catch(() => '');
      if (file.endsWith('.pressure')) {
        for (const [, key, total] of text.matchAll(/^(some|full) .*total=(\d+)$/gm)) {
          counters[`${file.split('.')[0]}_${key}_us`] = Number(total);
        }
      } else if (file === 'cpu.max') {
        const [quota, period] = text.split(' ').map(Number);
        if (quota > 0 && period > 0) counters.quota_cores = quota / period;
      } else {
        for (const [, key, n] of text.matchAll(
          /^(nr_periods|nr_throttled|throttled_usec|high|max|oom|oom_kill) (\d+)$/gm,
        )) {
          counters[key] = Number(n);
        }
      }
    }),
  );
  return counters;
}

export function delta(before: Counts, now: Counts, ms: number) {
  const diff: Counts = {};
  for (const [key, n] of Object.entries(now)) {
    const change = n - before[key];
    if (!(ms > 0 && change >= 0) || key === 'quota_cores') continue;
    if (key.endsWith('_us')) diff[key.slice(0, -3)] = change / (ms * 1000);
    else diff[key] = change;
  }
  return diff;
}

type Phase = 'setup' | 'context' | 'page' | 'body' | 'teardown';
export type Transition = { attemptId: number; phase: Phase; at: number };
const enabled = process.env.MW_SHADOW === '1' && !!process.env.MW_RESULT;
export function phase(attemptId: number, phase: Phase) {
  if (enabled)
    parentPort?.postMessage({
      transition: { attemptId, phase, at: performance.now() },
    });
}

type Traffic = { started: number; completed: number; cancelled: number };
export function flow(before: Traffic | null, now: Traffic | null, ms: number) {
  if (!before || !now || ms <= 0) return null;
  const rates: Counts = {};
  for (const key of ['started', 'completed', 'cancelled'] as const) {
    const change = now[key] - before[key];
    if (!(change >= 0)) return null;
    rates[key + '_s'] = (1000 * change) / ms;
  }
  return rates;
}

async function upstream(server: string) {
  const response = await fetch(server + '/__mw/stats', {
    signal: AbortSignal.timeout(200),
    redirect: 'error',
  });
  if (!response.ok) return null;
  const { hit, pressure }: { hit: number; pressure?: Traffic } = await response.json();
  return pressure ? { hit, ...pressure } : null;
}

type Attempt = Transition & { durations: Counts; slot: number };

// @provenance rule: rule_mw_shadow_pressure
class Shadow {
  attempts = new Map<number, Attempt>();
  progress = new Progress();
  passed = 0;
  target?: number;
  changed?: number;
  server?: string;
  timer?: NodeJS.Timeout;
  pending?: Promise<void>;
  last?: { at: number; counters?: Counts; proxy: Traffic | null; server?: string };
  dropped = 0;
  stream = createWriteStream(process.env.MW_RESULT + '.shadow').on('error', () => {});

  write(row: object) {
    if (this.stream.destroyed || this.stream.writableNeedDrain) {
      this.dropped++;
      return;
    }
    this.stream.write(JSON.stringify({ at: Date.now(), ...row }) + '\n');
  }
  begin({ attemptId, parallelIndex }: Identity) {
    const at = performance.now();
    this.attempts.set(attemptId, {
      attemptId,
      at,
      phase: 'setup',
      durations: {},
      slot: parallelIndex,
    });
    this.progress.occupy(at, this.attempts.size);
  }
  transition({ attemptId, phase, at }: Transition) {
    const active = this.attempts.get(attemptId);
    if (!active || active.phase === 'teardown' || at < active.at) return;
    this.account(active, at);
    active.phase = phase;
  }
  account(active: Attempt, at: number) {
    const { durations, phase } = active;
    durations[phase] = (durations[phase] ?? 0) + (at - active.at);
    active.at = at;
  }
  end(attemptId: number, status: Status) {
    const active = this.attempts.get(attemptId);
    if (!active) return;
    const at = performance.now();
    this.account(active, at);
    this.attempts.delete(attemptId);
    this.progress.occupy(at, this.attempts.size);
    if (status === 'passed') this.passed++;
    this.write({
      attemptId,
      slot: active.slot,
      status,
      durations_ms: active.durations,
    });
  }
  limit(target: number) {
    if (target !== this.target) this.changed = performance.now();
    this.target = target;
  }
  start() {
    this.sample();
    this.timer = setInterval(() => this.sample(), 250).unref();
  }
  sample() {
    const start = performance.now();
    const phases: Counts = {};
    for (const { phase } of this.attempts.values()) phases[phase] = (phases[phase] ?? 0) + 1;
    this.write({
      phases,
      passed: this.passed,
      active: this.attempts.size,
      target: this.target,
      since_change_ms: this.changed === undefined ? null : start - this.changed,
      ...this.progress.sample(start, this.attempts.size, this.passed),
    });
    if (!this.pending) {
      this.pending = this.resources(start)
        .catch(() => {
          this.dropped++;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
  }
  async resources(start: number) {
    const path = process.env.BENCH_CGROUP;
    const server = this.server;
    const [counters, proxy] = await Promise.all([
      path ? cgroup(path) : undefined,
      server ? upstream(server).catch(() => null) : null,
    ]);
    const last = this.last;
    const interval_ms = last ? start - last.at : 0;
    const stalls = counters && last?.counters && delta(last.counters, counters, interval_ms);
    const rates = last && server === last.server ? flow(last.proxy, proxy, interval_ms) : null;
    this.last = { at: start, counters, proxy, server };
    this.write({
      interval_ms,
      counters,
      stalls,
      proxy,
      rates,
      read_ms: performance.now() - start,
    });
  }
  async close() {
    clearInterval(this.timer);
    await this.pending;
    this.write({ passed: this.passed, dropped: this.dropped });
    this.stream.end();
  }
}

export const shadow = enabled && isMainThread ? new Shadow() : undefined;
