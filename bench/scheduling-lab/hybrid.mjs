// Experiment 09: independent admission guards, bounded planning, local feedback.
import {readFileSync, renameSync, writeFileSync} from 'node:fs';

// Follow-up only: loopback delays are known to be independent of request load.
export function feedbackWidth(width,limit,job,elapsed) {
  return !job.cpu && elapsed>=2*job.ms ? Math.min(width+1,limit) : width;
}

export class History {
  constructor(file, version) {
    this.file = file;
    this.version = version;
    this.entries = new Map();
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data.version !== version || !Array.isArray(data.hints)) return;
      for (const [key,row] of data.entries) {
        if (!(Number.isFinite(row.ms) && row.ms>0 && Number.isFinite(row.inflation) &&
              row.inflation>=1)) throw Error('bad sample');
        this.entries.set(key,row);
      }
      this.hints = data.hints;
    } catch {
      this.entries.clear();
    }
  }

  predict(job) {
    return {...job,...this.entries.get(job.key)};
  }

  observe(job,elapsed,sharing) {
    if (!(elapsed>0 && Number.isFinite(elapsed) && sharing>=1 && Number.isFinite(sharing)))
      throw Error('invalid observation');
    const prev = this.entries.get(job.key);
    const blend = (old,value) => old===undefined ? value : .65*old+.35*value;
    this.entries.set(job.key,{
      ms:blend(prev?.ms, elapsed/sharing),
      inflation:blend(prev?.inflation, sharing),
    });
  }

  save() {
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp,JSON.stringify({version:this.version,hints:this.hints ?? [],entries:[...this.entries]}));
    renameSync(temp,this.file);
  }
}

// Only the lab's predecessor and exclusive-resource constraints. The caller
// owns eligibility and the hard slot limit, never the ranking policy.
export function readySet(jobs, pending, active, done) {
  return pending.filter(i=>{
    const {after,lock} = jobs[i];
    return (after===undefined || done.has(after)) &&
      (!lock || !active.some(j=>jobs[j].lock===lock));
  });
}

export function choose(jobs, ready, active, mode) {
  if (mode==='fifo' || mode==='planned') return ready[0];
  const wantCPU = !active.some(i=>jobs[i].cpu);
  const preferred = ready.filter(i=>jobs[i].cpu===wantCPU);
  const pool = preferred.length ? preferred : ready;
  const longest = pool.reduce((a,b)=>jobs[b].ms>jobs[a].ms ? b : a);
  // Stay close to the plan unless the predicted tail has moved substantially.
  if (mode==='hybrid' && jobs[longest].ms<=1.5*jobs[pool[0]].ms) return pool[0];
  return longest;
}

// One logical CPU, fluid sharing for browser jobs, independent API waits.
export function estimate(jobs, order, width, greedyOrder) {
  const pending = order.slice(), active = [], done = new Set();
  const left = jobs.map(j=>j.ms);
  let ms = 0;
  while (pending.length || active.length) {
    while (pending.length && active.length<width) {
      const ready = readySet(jobs,pending,active,done);
      if (!ready.length) break;
      const i = greedyOrder ? choose(jobs,ready,active,'greedy') : ready[0];
      greedyOrder?.push(i);
      active.push(i);
      pending.splice(pending.indexOf(i),1);
    }
    if (!active.length) throw Error('blocked queue');
    const n = active.filter(i=>jobs[i].cpu).length;
    const dt = Math.min(...active.map(i=>left[i]*(jobs[i].cpu ? n : 1)));
    ms += dt;
    for (let pos=active.length-1; pos>=0; pos--) {
      const i = active[pos];
      left[i] -= dt/(jobs[i].cpu ? n : 1);
      if (left[i]<1e-7) {
        done.add(i);
        active.splice(pos,1);
      }
    }
  }
  return ms;
}

export function plan(jobs, limit, budget) {
  const start = performance.now();
  const ids = jobs.map((_,i)=>i);
  let best = {order:ids,width:limit,ms:Infinity};
  let tried = 0;
  let seed = 971;
  const pick = () => {
    seed = (Math.imul(1664525,seed)+1013904223)>>>0;
    return Math.floor(seed/2**32*ids.length);
  };
  // Fixed candidate ceiling plus a wall deadline between complete simulations.
  while (tried<192 && performance.now()-start<budget) {
    const width = tried<2*limit ? limit-tried%limit : best.width;
    let order, ms;
    if (tried<limit) {
      order = [];
      ms = estimate(jobs,ids,width,order);
    } else {
      order = tried<2*limit ? ids.toSorted((a,b)=>jobs[b].ms-jobs[a].ms) : best.order.slice();
      if (tried>=2*limit) {
        const a = pick(), b = pick();
        [order[a],order[b]] = [order[b],order[a]];
      }
      ms = estimate(jobs,order,width);
    }
    if (ms<best.ms) best = {ms,width,order};
    tried++;
  }
  return {...best,tried,budget,planning_ms:performance.now()-start};
}
