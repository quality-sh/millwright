import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {scan} from './fingerprint.mjs';
import register from './workload.spec.cjs';

function category(h) {
  const browser = h.script || h.navigation || h.visual || h.ui;
  return browser && !h.api ? 0 : h.api && !browser ? 1 : -1;
}

export function choose(ready, active, hints, costs) {
  const prefer = active.some(i=>category(hints[i])===0) ? 1 : 0;
  const matches = ready.filter(i=>category(hints[i])===prefer);
  const pool = matches.length ? matches : ready;
  return costs ? pool.reduce((a,b)=>costs[b]>costs[a] ? b : a) : pool[0];
}

export function interleave(ids, hints) {
  const lane = i => category(hints[i]);
  const queues = [[],[]];
  for (const i of ids) queues[lane(i)]?.push(i);
  let next = ids.map(lane).find(k=>k>=0);
  return ids.map(i => {
    if (lane(i)<0) return i;
    if (!queues[next].length) next = 1-next;
    const id = queues[next].shift();
    next = 1-next;
    return id;
  });
}

export function counters(before, after) {
  const metrics = {};
  for (const name of ['TaskDuration','ScriptDuration','LayoutDuration','RecalcStyleDuration']) {
    const delta = after.find(m=>m.name===name)?.value - before.find(m=>m.name===name)?.value;
    if (!(delta >= 0)) throw Error(`Missing/reset ${name}`);
    metrics[name] = 1000*delta;
  }
  return metrics;
}

const clock = () => performance.now();

async function trial(browser, baseURL, tests, queue, width, instrument, select) {
  const contexts = [];
  const fixtures = [];
  try {
    // Each body gets an independent context. Measure setup separately from the queue.
    for (const {page} of tests) {
      const context = await browser.newContext({baseURL});
      contexts.push(context);
      fixtures.push(page ? {page:await context.newPage()} : {request:context.request});
    }
    const results = [];
    const ready = queue.slice(), active = new Set(), order = [];
    let decision_ms = 0;
    const start = clock();
    async function slot() {
      while (ready.length) {
        const decided = clock();
        const i = select ? select(ready,[...active]) : ready[0];
        const position = ready.indexOf(i);
        assert.ok(position>=0);
        ready.splice(position,1);
        order.push(i);
        active.add(i);
        decision_ms += clock()-decided;
        const {title, run} = tests[i];
        const {page} = fixtures[i];
        const admitted = clock();
        let session, before;
        if (instrument && page) {
          session = await page.context().newCDPSession(page);
          await session.send('Performance.enable', {timeDomain:'threadTicks'});
          before = await session.send('Performance.getMetrics');
        }
        const begin = clock();
        await run(fixtures[i]);
        const end = clock();
        let metrics;
        if (session) {
          const after = await session.send('Performance.getMetrics');
          metrics = counters(before.metrics, after.metrics);
          await session.detach();
        }
        results.push({i,title,start_ms:admitted-start,body_ms:end-begin,slot_ms:clock()-admitted,metrics});
        active.delete(i);
      }
    }
    await Promise.all(Array.from({length:width},slot));
    const elapsed_ms = clock()-start;
    assert.equal(new Set(results.map(r=>r.i)).size, tests.length);
    return {width,order,elapsed_ms,results,decision_ms};
  } finally {
    for (const context of contexts) await context.close();
  }
}

async function main() {
  const require = createRequire(import.meta.url);
  const {chromium} = require('playwright');
  const started = clock();
  const source = scan(import.meta.dirname, ['workload.spec.cjs']);
  const scan_ms = clock()-started;
  const tests = [];
  register((title,run)=>tests.push({title,run,page:tests.length<3}));
  assert.deepEqual(source.map(s=>s.title), tests.map(t=>t.title));
  const ids = tests.map((_,i)=>i);
  const hints = source.map(s=>s.graph);
  const mixed = interleave(ids,hints);
  const prior = process.argv[2] && JSON.parse(readFileSync(process.argv[2])).probe;
  if (prior) assert.deepEqual(prior.per_test.map(t=>t.title),source.map(s=>s.title));
  const costs = prior?.per_test.map(t=>t.serial_ms);
  const server = createServer((req,res)=>{
    setTimeout(()=>res.end('ok'),Number(req.url.slice(1)));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const runs = [];
  let browser;
  try {
    browser = await chromium.launch({headless:true, args:['--disable-gpu']});
    await trial(browser,origin,tests,ids,1,true);
    let seed = prior ? 1731 : 731;
    for (let round=0; round<6; round++) {
      const shuffled = ids.slice();
      for (let i=ids.length-1; i>0; i--) {
        seed = (Math.imul(1664525,seed)+1013904223)>>>0;
        const j = Math.floor(seed/2**32*(i+1));
        [shuffled[i],shuffled[j]] = [shuffled[j],shuffled[i]];
      }
      for (const w of prior ? (round%2 ? [3,2] : [2,3]) : [2]) {
        const arms = prior ? [
          ['fifo',ids,w], ['shuffle',shuffled,w],
          ['source',ids,w,false,(r,a)=>choose(r,a,hints)],
          ['longest',ids.toSorted((i,j)=>costs[j]-costs[i]),w],
          ['greedy',ids,w,false,(r,a)=>choose(r,a,hints,costs)],
          ['planned',prior.oracle_s.by_width[w].order,w],
        ] : [
          ['serial',ids,1], ['cdp',ids,1,true], ['fifo',ids,2],
          ['mixed',mixed,2], ['shuffle',shuffled,2], ['wider',ids,3],
        ];
        for (const offset of [0,1,5,2,4,3]) {
          const [name,...args] = arms[(round+offset)%arms.length];
          const begin = clock();
          const result = await trial(browser,origin,tests,...args);
          runs.push({round,name,...result,including_context_ms:clock()-begin});
        }
      }
    }
    console.log(JSON.stringify({chromium:browser.version(),playwright:require('playwright/package.json').version,
      source,scan_ms,runs}));
  } finally {
    server.close();
    await browser?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
