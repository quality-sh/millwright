const fs = require('node:fs');
const delay = require('node:timers/promises').setTimeout;
const {ARM,OUT,PARALLEL,KIND} = process.env;
const n = Number(PARALLEL), packed = ['packed','quiet','tiles'].includes(ARM);
if (ARM !== 'stock') {
  process.env.MILLWRIGHT_LAZY_PAINT='1';
  if(packed) Object.assign(process.env,{MILLWRIGHT_PACK_RENDERERS:'1',MILLWRIGHT_RENDERER_LIMIT:'4'});
  require('../packages/millwright/src/patchLoader');
}
const {chromium,expect} = require('@playwright/test');
(async()=>{
 const opts=ARM==='stock'?{}:await require('../packages/millwright/src/asyncContext').applyMillwrightChromiumLaunchOptions({});
 if(ARM==='tiles') opts.args.push('--force-gpu-mem-available-mb=32');
 const b=await chromium.launch({...opts,executablePath:process.env.SHELL_PATH});
 try {
  const ctx=packed?await b.newContext():null;
  const pages=[];
  for(let i=0;i<n;i+=8) await Promise.all(Array.from({length:Math.min(8,n-i)},async(_,j)=>{
    const p=await (ctx||b).newPage();
    await p.goto(`http://t${i+j}.localhost:3018/`);
    pages.push(p);
  }));
  await delay(700);
  let done=0;
  const start=Date.now();
  const waits=pages.map(async p=>{
    if(KIND==='network') await p.goto(new URL('/hold',p.url()).href,{timeout:60000});
    if(KIND==='expect') await expect(p.locator('aside')).toBeVisible({timeout:60000});
    if(KIND==='click') await p.locator('button').click({timeout:60000});
    done++;
  });
  const all=Promise.all(waits); all.catch(()=>{});
  await delay(1500);
  fs.writeFileSync(OUT+'.ready','');
  while(!fs.existsSync(OUT+'.go')) await delay(25);
  const before={...process.__meter}, t=performance.now();
  await delay(5000);
  const ms=performance.now()-t;
  const counts=Object.fromEntries(Object.entries(before).map(([k,v])=>[k,process.__meter[k]-v]));
  fs.writeFileSync(OUT+'.end','');
  if(done) throw Error('early completion');
  const sent=Date.now();
  if(KIND==='network') await fetch('http://127.0.0.1:3018/release');
  else await Promise.all(pages.map(p=>p.evaluate(()=>setTimeout(()=>{document.querySelector('button').disabled=false;document.body.appendChild(document.createElement('aside')).textContent='ready'},2000))));
  await all;
  fs.writeFileSync(OUT+'.sample',JSON.stringify({ms,counts,done,elapsed:Date.now()-start,releaseMs:Date.now()-sent}));
 } finally { await b.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
