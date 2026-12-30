import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import manifest from './manifest.json' with { type: 'json' };

process.chdir(import.meta.dirname);
const cwd = resolve('upstream');
assert(!cwd.split('/').some(part => part.startsWith('.')), 'Hidden checkout breaks candidate discovery');
const suite = 'tests/playwright-test';
const stable = `${suite}/stable-test-runner/node_modules/@playwright/test`;
const git = (...args) => execFileSync('git', args, { cwd, encoding:'utf8' }).trim();
function verify() {
  assert.equal(git('rev-parse','HEAD'), manifest.sha);
  git('diff','--exit-code','HEAD','--',suite);
  assert.equal(git('status','--porcelain','--',suite), '');
}
verify();
assert.equal(process.versions.node.split('.')[0], '22');
for (const path of [`upstream/${stable}`, 'upstream/packages/playwright-test', '.runner/node_modules/@playwright/test'])
  assert.equal(JSON.parse(readFileSync(`${path}/package.json`)).version,'1.62.1');
const all = readdirSync(`${cwd}/${suite}`).filter(f => f.endsWith('.spec.ts')).map(f => f.slice(0,-8)).sort();
for (const name in manifest.excluded) assert(all.includes(name), name);
const files = all.filter(name => !Object.hasOwn(manifest.excluded,name));
const subset = process.argv.slice(2);
for (const name of subset) assert(files.includes(name),name);
const shard = Number(process.env.SHARD || 0);
const shards = Number(process.env.SHARDS || 1);
const selected = subset.length ? subset : files.filter((_,i) => i % shards === shard);
assert(selected.length);
mkdirSync('results',{recursive:true});
writeFileSync(`results/inventory-${shard}.json`, JSON.stringify({sha:manifest.sha,files,selected,shard,shards}));
console.log(`${files.length}/${all.length}`,selected);

async function run(name, side) {
  const log = resolve(`results/${name}.${side}.jsonl`);
  writeFileSync(log,'');
  const child = spawn(process.execPath, [
    `${stable}/cli.js`, 'test', `--config=${suite}/playwright.config.ts`, '--project=playwright-test',
    '--workers=1','--retries=0','--timeout=30000',`--reporter=${resolve('reporter.cjs')}`,
    `/${name.replaceAll('.', '\\.')}\\.spec\\.ts$`
  ], { cwd, detached:true, stdio:'inherit', env:{
    ...process.env, PATH:`${resolve('bin')}:${process.env.PATH}`, MW_NODE:process.execPath,
    MW_CLI:`${cwd}/packages/playwright-test/cli.js`, MW_RUNNER:resolve('.runner/src/runner.ts'),
    MW_SIDE:side, MW_EVENTS:log
  }});
  let expired = false;
  const kill = pid => {
    try { process.kill(-pid,'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  };
  const events = () => readFileSync(log,'utf8').split('\n').slice(0,-1).map(line => JSON.parse(line));
  const deadline = setTimeout(() => {
    expired = true;
    kill(child.pid);
  }, 900000);
  const [code,signal] = await new Promise((done,fail) => {
    child.once('error',fail).once('exit',(...args) => done(args));
  });
  clearTimeout(deadline);
  const rows = events();
  if (signal || !rows.some(r => r[0] === 'finish')) {
    for (const [type,,pid] of rows) if (type === 'launch') kill(pid);
  }
  appendFileSync(log, JSON.stringify(['exit',code,signal,expired])+'\n');
  console.log(name,side,code,signal,rows.filter(r => r[0]==='launch').length,'launches',rows.find(r => r[0]==='error') || '');
  verify();
}
for (const name of selected)
  for (const side of ['oracle','candidate']) await run(name,side);
