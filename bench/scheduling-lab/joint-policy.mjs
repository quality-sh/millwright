import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const bytes = readFileSync(new URL('./joint/winner.json',import.meta.url));
if (createHash('sha256').update(bytes).digest('hex')!==
    'eb8e468999e4ea3489bbd267df44817dc9ef4cf6f0dd2f2b4422958a217c4edf')
  throw Error('expected frozen joint winner');
const rule = JSON.parse(bytes);

// One-core probe, three hard slots. Use browser overlap as a contention
// surrogate; this is neither process CPU attribution nor Linux PSI.
export class Joint {
  constructor(mode) {
    this.mode = mode;
    this.adaptive = ['joint','width','hand'].includes(mode);
    this.width = mode==='maxGreedy' ? 3 : rule.start;
    this.previous = this.last = this.busy = this.local = this.growth = this.next = 0;
    this.samples = [];
  }

  pick(jobs,ready,active) {
    if (['width','fixed'].includes(this.mode)) return ready[0];
    const want = active.filter(i=>jobs[i].cpu).length<rule.mix;
    const longest = ['hand','maxGreedy'].includes(this.mode);
    const candidates = longest ? ready : ready.slice(0,rule.window);
    const matches = candidates.filter(i=>jobs[i].cpu===want);
    const pool = matches.length ? matches : candidates;
    return longest ? pool.reduce((a,b)=>jobs[b].ms>jobs[a].ms ? b : a) : pool[0];
  }

  observe(ms,local) {
    if (this.local>1) this.busy += ms-this.last;
    this.last = ms;
    this.local = local;
  }

  tick(ms,active,done,age,memory) {
    this.observe(ms,this.local);
    const stall = this.busy/(ms-this.previous);
    this.previous = ms;
    this.busy = 0;
    const n = this.width;
    const cut = () => Math.max(1,Math.floor(n/2));
    if (memory>=.78) this.width = cut();
    else if (active<=n && ms>=this.next) {
      if (age>=(this.mode==='hand' ? .40 : rule.age)) this.width = cut();
      else if (stall<rule.stall && done>this.growth) this.width = Math.min(3,n+1);
    }
    if (this.width>n) this.growth = done;
    if (this.width!==n) this.next = ms+1000*rule.cooldown;
    this.samples.push({ms,active,done,stall,age,memory,width:this.width});
    return this.width;
  }
}
