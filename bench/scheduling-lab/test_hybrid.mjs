import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {estimate, plan, choose, History, readySet, feedbackWidth} from './hybrid.mjs';

const browser = {key:'ui',cpu:true,ms:100};
const api = {key:'api',cpu:false,ms:100};
const jobs = [browser,browser,api,api];

test('only successful API evidence opens a reserved spare slot in the delay probe', () => {
  assert.equal(feedbackWidth(2,3,browser,300),2);
  assert.equal(feedbackWidth(2,3,api,140),2);
  assert.equal(feedbackWidth(2,3,api,220),3);
  assert.equal(feedbackWidth(3,3,api,300),3);
});

test('shared CPU makes a mixed queue faster at equal width', () => {
  assert.equal(estimate(jobs,[0,1,2,3],2),300);
  assert.equal(estimate(jobs,[0,2,1,3],2),200);
  const best = plan(jobs,2,100);
  assert.equal(best.ms,200);
  assert.deepEqual(best.order.toSorted(),[0,1,2,3]);
  assert.ok(best.width<=2);
});

test('zero planning budget returns a legal fallback, cycles never dispatch', () => {
  const fallback = plan(jobs,1,0);
  assert.equal(fallback.width,1);
  assert.equal(fallback.tried,0);
  assert.throws(()=>estimate([{...api,after:1},{...api,after:0}],[0,1],2),/blocked/);
});

test('locks, completion dependencies and the externally allowed set outrank the plan', () => {
  const queue = [{...browser,lock:'x'},{...api,lock:'x'},{...api,after:0},browser];
  assert.deepEqual(readySet(queue,[2,1,3],[0],new Set()),[3]);
  assert.deepEqual(readySet(queue,[2,1,3],[],new Set([0])),[2,1,3]);
  assert.equal(choose(queue,[3],[0],'hybrid'),3);
  assert.equal(estimate(queue,[0,1,2,3],3),300);
});

test('observations change subsequent rankings; cache survives restart but not changed inputs', t => {
  const dir = mkdtempSync(join(tmpdir(),'mw-cache-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'history.json');
  const history = new History(file,'project-a');
  const tasks = [{...api,key:'fast'},api];
  const live = () => tasks.map(job=>history.predict(job));
  assert.equal(choose(live(),[0,1],[],'greedy'),0);
  history.observe(api,400,1);
  assert.equal(choose(live(),[0,1],[],'greedy'),1);
  history.observe(browser,200,2);
  history.save();
  const loaded = new History(file,'project-a');
  assert.equal(loaded.predict(api).ms,live()[1].ms);
  assert.equal(loaded.predict(browser).ms,100);
  assert.ok(loaded.predict(browser).inflation>1);
  assert.equal(new History(file,'project-b').predict(api).ms,100);
  writeFileSync(file,'{');
  assert.equal(new History(file,'project-a').predict(api).ms,100);
});
