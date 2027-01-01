import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, decode } from './score.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from './manifest.json' with { type: 'json' };

test('a green-looking partial inventory cannot replace the pinned runner scorecard', t => {
  const dir = mkdtempSync(join(tmpdir(), 'score-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'inventory-0.json'), JSON.stringify({
    sha:manifest.sha,files:['fixture'],selected:['fixture'],shards:1,shard:0
  }));
  for (const side of ['candidate','oracle']) {
    const rows = [['suite',['x'],{x:'passes'}],['start','x'],['launch',side],['end','x','passed'],['finish','passed'],['exit',0,null,false]];
    writeFileSync(join(dir,`fixture.${side}.jsonl`),rows.map(v => JSON.stringify(v)).join('\n'));
  }
  const score = spawnSync(process.execPath,['score.mjs',dir,'https://example.invalid/run'],{cwd:import.meta.dirname,encoding:'utf8'});
  assert.notEqual(score.status,0);
  assert.match(score.stderr,/inventory/i);
});

test('a retry must not erase an earlier failed attempt', () => {
  assert.throws(() => decode([['suite',['x']],['start','x'],['end','x','failed'],
    ['start','x'],['launch','candidate'],['end','x','passed']], 'candidate'), /duplicate/);
});

test('joins by identity, scores only exercised passes and keeps missing results', () => {
  const oracle = { a:'passed', b:'passed', c:'failed', d:'passed', e:'skipped' };
  const candidate = { c:'passed', b:'timedOut', a:'passed', e:'skipped' };
  assert.deepEqual(summarize(oracle, candidate), {
    total:5, oracle:3, candidate:2, shared:1, only:1, missing:2,
    errors:[1,0], timeouts:[0,1], crashes:[0,1], notRun:[0,0], skipped:[1,1], unexercised:[0,0]
  });
});

test('no credit for bypass, delegated debug mode, or aborted case', () => {
  const events = [
    ['suite',['a','b','c','d','e']], ['start','a'], ['end','a','passed'],
    ['start','b'], ['launch','delegate'], ['end','b','passed'],
    ['start','c'], ['launch','candidate'], ['end','c','passed'],
    ['start','d'], ['launch','candidate']
  ];
  assert.deepEqual(decode(events,'candidate','timedOut'), {
    a:'unexercised', b:'unexercised', c:'passed', d:'timedOut', e:'notRun'
  });
});

test('rejects empty collection and duplicate identities', () => {
  assert.throws(() => decode([], 'oracle'));
  assert.throws(() => decode([['suite',['a','a']]], 'oracle'));
});

test('core excludes only delegated suites and merged reporter variants', async () => {
  const { coreCase } = await import('./score.mjs');
  assert.equal(coreCase('reporter-json','created › x'),true);
  assert.equal(coreCase('reporter-line','merged › x'),false);
  assert.equal(coreCase('reporter-html','created › x'),false);
  assert.equal(coreCase('playwright.ct-react','x'),false);
  assert.equal(coreCase('deps','merged › x'),true);
});
