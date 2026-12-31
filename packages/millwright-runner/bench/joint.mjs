import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { availableParallelism } from 'node:os';

function classify(groups, scan) {
  const files = [...new Set(groups.map(g => g.file))];
  const profiles = scan(process.cwd(), files);
  const local = new Set();
  for (const group of groups) {
    const [spec] = group.tests;
    if (group.tests.length !== 1 || spec.retries || !spec.timeout) throw Error('Expected independent timed tests');
    const matches = profiles.filter(r => resolve(r.file) === group.file && r.title === spec.title);
    if (matches.length !== 1) throw Error('Missing or ambiguous source profile');
    const g = matches[0].graph;
    if (!g.api || g.ui || g.navigation || g.script || g.visual || g.locator) local.add(group);
  }
  return local;
}

function sensors(dir) {
  const read = name => readFileSync(join(dir, name), 'utf8').trim();
  const [quota, period] = read('cpu.max').split(/\s+/).map(Number);
  const cores = Math.min(availableParallelism(), quota / period);
  const limit = Number(read('memory.max'));
  if (![limit, cores].every(n => Number.isFinite(n) && n > 0)) throw Error('Invalid benchmark limits');
  const psi = () => {
    const match = /^some .*total=(\d+)$/m.exec(read('cpu.pressure'));
    if (!match) throw Error('Missing cgroup CPU pressure');
    return Number(match[1]);
  };
  let last = psi();
  const usage = () => Number(/^usage_usec (\d+)$/m.exec(read('cpu.stat'))?.[1]);
  let previous = usage();
  return { cores, sample(ms) {
    const total = psi();
    const current = usage();
    const cpu = (current - previous) / (ms * 1000 * cores);
    if (!Number.isFinite(cpu) || cpu < 0) throw Error('Invalid CPU reading');
    previous = current;
    const memory = Number(read('memory.current')) / limit;
    if (total < last || !Number.isFinite(memory) || ms <= 0) throw Error('Invalid benchmark reading');
    const stall = Math.min(1, (total - last) / (ms * 1000));
    last = total;
    return { memory, stall, cpu };
  } };
}

export async function createPolicy(plan, env, now = () => performance.now()) {
  const before = now();
  const { scan } = await import('../../../bench/scheduling-lab/fingerprint.mjs');
  const browser = classify(plan.groups, scan);
  const scan_ms = now() - before;
  const { instance } = await WebAssembly.instantiate(readFileSync(join(env.MW_BIN, 'joint.wasm')));
  const rust = instance.exports;
  const sensor = sensors(env.BENCH_CGROUP);
  const trained = ['F', 'H'].includes(env.ARM);
  const initial = (trained ? rust.pilot : rust.start)(sensor.cores, plan.workers);
  const running = new Map();
  const samples = [];
  const start = now();
  let last = start, done = 0, moves = 0, local = 0;
  let passed = 0, total = 0;
  return {
    target: initial,
    full() { return running.size >= this.target; },
    reserve(queue, at = now()) {
      const ready = [];
      let mask = 0;
      for (const group of queue.values()) {
        if (browser.has(group)) mask |= 1 << ready.length;
        ready.push(group);
        if (ready.length === 32) break;
      }
      if (!ready.length) return;
      const offset = rust.choose(sensor.cores, local, mask, ready.length);
      const group = ready[offset];
      if (this.full() || running.has(group)) throw Error('Invalid benchmark reservation');
      if (offset) moves++;
      if (browser.has(group)) local++;
      running.set(group, at);
      return group;
    },
    complete(group, success = true) {
      const since = running.get(group);
      if (!running.delete(group)) throw Error('Unknown benchmark completion');
      if (success) {
        passed++;
        total += (now() - since) / 1000;
      }
      if (browser.has(group)) local--;
      done++;
    },
    sample(at = now()) {
      const { stall, memory, cpu } = sensor.sample(at - last);
      last = at;
      let age = 0;
      for (const [group, since] of running) age = Math.max(age, (at - since) / group.tests[0].timeout);
      const ms = at - start;
      this.target = trained
        ? rust.feedback(plan.workers, ms / 1000, this.target, running.size, passed, memory, age, cpu, total, env.ARM === 'F')
        : rust.target(plan.workers, Math.floor(ms / 1000), this.target, running.size, done, memory, age, stall);
      samples.push({ ms, stall, cpu, memory, age, done, passed, total, active: running.size, target: this.target });
    },
    finish() {
      if (running.size || done !== plan.groups.length) throw Error('Incomplete benchmark queue');
      writeFileSync(env.MW_RESULT + '.joint', JSON.stringify({
        arm: env.ARM, initial, cores: sensor.cores, scan_ms, done, passed, browser: browser.size, moves, samples,
      }));
    },
  };
}
