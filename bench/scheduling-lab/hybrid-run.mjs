// One isolated run of a trusted probe. Never load a user project.
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import register from './workload.spec.cjs';
import {History, choose, plan, readySet, feedbackWidth} from './hybrid.mjs';

const require = createRequire(import.meta.url);
const {chromium,request} = require('playwright');
const [mode,phase,blockText,file,fixture,variant] = process.argv.slice(2);
const joint = process.env.MW_JOINT_PROBE==='1' ? new (await import('./joint-policy.mjs')).Joint(mode) : null;
const replay = fixture && JSON.parse(readFileSync(fixture));
const block = Number(blockText);
const now = () => performance.now();
const titleList = [];
register((title,run)=>titleList.push({title,run}));
const stats = {mode,phase,block,scan_ms:0,persist_ms:0,planning_ms:0,decision_ms:0,
  playwright:require('playwright/package.json').version,hit:false,overrides:0};
let history;
if (mode!=='fifo' && !['fixed','width'].includes(mode)) {
  const start = now();
  const hash = createHash('sha256').update(`one-core-v1:${stats.playwright}`);
  for (const name of ['workload.spec.cjs','fingerprint.mjs','hybrid.mjs','hybrid-run.mjs'])
    hash.update(readFileSync(new URL(name,import.meta.url)));
  history = new History(file,hash.digest('hex'));
  if (replay) {
    history.hints = replay.hints;
    for (const task of replay.completed)
      history.observe(task,task.end-task.start,task.sharing);
  }
  stats.hit = history.hints?.length===titleList.length;
  if (!stats.hit) {
    const {scan} = await import('./fingerprint.mjs');
    const source = scan(import.meta.dirname,['workload.spec.cjs']);
    assert.deepEqual(source.map(r=>r.title), titleList.map(t=>t.title));
    history.hints = source.map(r=>r.graph);
  }
  stats.scan_ms = now()-start;
}

// Same six bodies repeated six times with fresh isolation. In two blocks
// scatter the bodies, rather than forcing FIFO through a browser-only wave.
const queue = Array.from({length:36},(_,i)=>({type:Math.floor(i/6),rep:i%6}));
if (block%2) {
  let seed = block+773;
  for (let i=queue.length-1; i>0; i--) {
    seed = (Math.imul(1664525,seed)+1013904223)>>>0;
    const j = Math.floor((i+1)*seed/2**32);
    [queue[i],queue[j]] = [queue[j],queue[i]];
  }
}
const jobs = queue.map(({type,rep})=>{
  const hint = history?.hints[type];
  const job = {key:titleList[type].title, cpu:hint ? !hint.api || !!hint.script : joint ? type<3 : false,
    ms:joint && mode!=='maxGreedy' ? 2000 : 120, type, rep, lock:type===1 && rep%2===0 ? 'editor' : undefined,
    after:type===4 ? queue.findIndex(q=>q.type===3 && q.rep===rep) : undefined};
  return history?.predict(job) ?? job;
});
const limit = 3;
let pending = jobs.map((_,i)=>i);
stats.width = limit;
if (joint) {
  stats.width = joint.width;
  stats.samples = joint.samples;
} else if (replay) {
  assert.equal(mode,'hybrid');
  assert.ok(['fixed','feedback','wide'].includes(variant));
  assert.equal(replay.width,2);
  pending = replay.order;
  stats.width = variant==='wide' ? limit : replay.width;
  stats.variant = variant;
  stats.priors = jobs.map(j=>j.ms);
} else if (mode==='planned' || mode==='hybrid') {
  const predicted = Math.max(jobs.reduce((s,j)=>s+j.ms,0)/limit,
                             jobs.reduce((s,j)=>s+(j.cpu ? j.ms : 0),0));
  const solution = plan(jobs,limit,Math.min(250,predicted*.01));
  pending = solution.order;
  Object.assign(stats,{width:solution.width,planning_ms:solution.planning_ms,
    budget:solution.budget,tried:solution.tried,predicted_ms:solution.ms});
}
stats.initial = pending.slice();
stats.tasks = [];
const active = new Map(), done = new Set();
const starts = new Map();
function occupancy() {
  joint?.observe(now()-start,[...active.keys()].filter(i=>jobs[i].cpu).length);
}
let start, last, shared = 0;
function advance(t) {
  const browsers = [...active.keys()].filter(i=>jobs[i].cpu).length;
  if (browsers) shared += (t-last)/browsers;
  last = t;
}

const server = createServer((req,res)=>{
  const delay = Number(req.url.slice(1));
  const slow = phase==='shock' && now()-start>=1000;
  setTimeout(()=>res.end('ok'),slow ? delay*3 : delay);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const baseURL = `http://127.0.0.1:${server.address().port}`;
let browser;
async function execute(i) {
  const {key,type,rep,lock,after,ms} = jobs[i];
  const admitted = now();
  if (joint) starts.set(i,admitted);
  advance(admitted);
  const clock = shared;
  const ctx = type<3 ? await browser.newContext() : await request.newContext({baseURL});
  let begin,end;
  try {
    const fixtures = type<3 ? {page:await ctx.newPage()} : {request:ctx};
    begin = now();
    await titleList[type].run(fixtures);
    end = now();
  } finally {
    if (type<3) await ctx.close();
    else await ctx.dispose();
  }
  const finished = now();
  advance(finished);
  active.delete(i);
  if (joint) {
    starts.delete(i);
    occupancy();
  }
  done.add(i);
  const elapsed = finished-admitted;
  const sharing = jobs[i].cpu ? Math.max(1,elapsed/(shared-clock)) : 1;
  stats.tasks.push({i,key,rep,lock,after,start:admitted-start,end:finished-start,
    body_ms:end-begin,prior:ms,sharing});
  const update = now();
  if (variant==='feedback' && pending.length) {
    const next = feedbackWidth(stats.width,limit,jobs[i],elapsed);
    if (next!==stats.width) stats.grew_ms = finished-start;
    stats.width = next;
  }
  if (history && (!joint || mode==='hand' || mode==='maxGreedy')) {
    history.observe(jobs[i],elapsed,mode==='hand' ? 1 : sharing);
    if (mode!=='planned') {
      for (const j of pending) if (jobs[j].key===key) jobs[j] = history.predict(jobs[j]);
    }
  }
  stats.decision_ms += now()-update;
}

try {
  browser = await chromium.launch({headless:true,args:['--disable-gpu']});
  stats.chromium = browser.version();
  last = start = now();
  let nextTick = start+1000;
  while (pending.length || active.size) {
    if (joint?.adaptive && pending.length && now()>=nextTick) {
      const tick = now();
      const mem = readFileSync('/proc/meminfo','utf8');
      const memory = 1-Number(mem.match(/MemAvailable:\s+(\d+)/)[1])/Number(mem.match(/MemTotal:\s+(\d+)/)[1]);
      const age = starts.size ? (tick-Math.min(...starts.values()))/30000 : 0;
      stats.width = joint.tick(tick-start,active.size,done.size,age,memory);
      stats.decision_ms += now()-tick;
      nextTick = tick+1000;
    }
    while (pending.length && active.size<stats.width) {
      const tick = now();
      const current = [...active.keys()];
      const ready = readySet(jobs,pending,current,done);
      if (!ready.length) break;
      const i = joint ? joint.pick(jobs,ready,current) : choose(jobs,ready,current,mode);
      assert.ok(ready.includes(i));
      if (i!==ready[0]) stats.overrides++;
      pending.splice(pending.indexOf(i),1);
      stats.decision_ms += now()-tick;
      active.set(i,execute(i));
      if (joint) occupancy();
    }
    assert.ok(active.size,'blocked queue');
    if (joint?.adaptive && pending.length) {
      let timer;
      const tick = new Promise(resolve=>{timer=setTimeout(resolve,Math.max(1,nextTick-now()));});
      try { await Promise.race([...active.values(),tick]); }
      finally { clearTimeout(timer); }
    } else await Promise.race(active.values());
  }
  stats.queue_ms = now()-start;
  assert.equal(done.size,jobs.length);
  if (history) {
    const tick = now();
    history.save();
    stats.persist_ms = now()-tick;
  }
} finally {
  server.close();
  await browser?.close();
}
console.log(JSON.stringify(stats));
