// Five longer synthetic regimes. Keep actual work out of the planner's input.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {History, choose, plan, readySet} from './hybrid.mjs';

export function replay(queue, mode, limit, servers) {
  const history = new History('/dev/null','simulation');
  const jobs = queue.map(({key,cpu,ms,after,lock})=>({key,cpu,ms,after,lock}));
  const ids = jobs.map((_,i)=>i);
  const lower = Math.max(jobs.reduce((s,j)=>s+j.ms,0)/limit,
                         jobs.reduce((s,j)=>s+(j.cpu ? j.ms : 0),0));
  const result = ['planned','hybrid'].includes(mode)
    ? plan(jobs,limit,Math.min(250,lower*.01))
    : {width:limit,order:ids,planning_ms:0};
  const pending = result.order.slice(), active = [], done = new Set(), order = [];
  let ms = 0, decision_ms = 0;
  while (pending.length || active.length) {
    const tick = performance.now();
    while (pending.length && active.length<result.width) {
      const running = active.map(x=>x.i);
      const ready = readySet(jobs,pending,running,done);
      if (!ready.length) break;
      const i = choose(jobs,ready,running,mode);
      pending.splice(pending.indexOf(i),1);
      active.push({i,stage:0,left:queue[i].local,start:ms,solo:0});
      order.push(i);
    }
    decision_ms += performance.now()-tick;
    if (!active.length) throw Error('blocked queue');
    const slow = [Math.max(1,active.filter(x=>x.stage===0).length),1,
      Math.max(1,active.filter(x=>x.stage===2).length/servers)];
    const dt = Math.min(...active.map(x=>x.left*slow[x.stage]));
    const browsers = active.filter(x=>jobs[x.i].cpu).length;
    ms += dt;
    for (let p=active.length-1;p>=0;p--) {
      const x = active[p], i = x.i;
      x.solo += jobs[i].cpu ? dt/browsers : dt;
      x.left -= dt/slow[x.stage];
      if (x.left>1e-7) continue;
      x.stage++;
      if (x.stage<3) {
        x.left = x.stage===1 ? queue[i].delay : queue[i].service;
        continue;
      }
      active.splice(p,1);
      done.add(i);
      if (mode==='greedy' || mode==='hybrid') {
        const update = performance.now();
        history.observe(jobs[i],ms-x.start,Math.max(1,(ms-x.start)/x.solo));
        for (const j of pending) if (jobs[j].key===jobs[i].key) jobs[j]=history.predict(jobs[j]);
        decision_ms += performance.now()-update;
      }
    }
  }
  return {ms,order,width:result.width,planning_ms:result.planning_ms,decision_ms};
}

function workload(sizes,seed,kind) {
  const rand = () => {
    seed = (Math.imul(1664525,seed)+1013904223)>>>0;
    return seed/2**32;
  };
  const mean = sizes.reduce((a,b)=>a+b)/sizes.length;
  const jobs = Array.from({length:87},(_,i)=>{
    const type = i%12;
    const scale = sizes[Math.floor(rand()*sizes.length)]/mean;
    const time = (2500+700*(type%6))*scale;
    const browser = type<6 || kind==='browser';
    const cpu = kind==='noisy' && type%4===0 ? !browser : browser;
    const local = time*(browser ? .8 : .04);
    const service = (time-local)*(kind==='server' ? .93 : .12);
    return {key:String(type),ms:4200,cpu,local,service,delay:time-local-service,
      lock:type===4 ? 'editor' : undefined};
  });
  if (kind==='clustered') jobs.sort((a,b)=>Number(b.cpu)-Number(a.cpu));
  else for (let i=jobs.length-1;i>0;i--) {
    const j = Math.floor(rand()*(i+1));
    [jobs[i],jobs[j]] = [jobs[j],jobs[i]];
  }
  for (let i=10;i<jobs.length;i+=11) jobs[i].after = i-10;
  return jobs;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const sizes = JSON.parse(readFileSync(new URL('./data/shapes.json',import.meta.url))).dashboards.duration_ms;
  const runs = [];
  for (const kind of ['clustered','shuffled','noisy','browser','server']) {
    for (let seed=101000;seed<101012;seed++) {
      const jobs = workload(sizes,seed,kind);
      const arms = {};
      for (const mode of ['fifo','greedy','planned','hybrid']) {
        const r = replay(jobs,mode,3,kind==='server' ? 1 : 3);
        const scan_ms = mode==='fifo' ? 0 : 1260;
        arms[mode] = {...r,scan_ms,total_ms:r.ms+scan_ms+r.decision_ms+r.planning_ms};
      }
      runs.push({kind,seed,arms});
    }
  }
  console.log(JSON.stringify(runs));
}
