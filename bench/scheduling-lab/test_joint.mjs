import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Joint} from './joint-policy.mjs';

test('joint policy only ranks ready jobs within its prefix, no duration tie-break', () => {
  const ctl = new Joint('joint');
  const jobs = Array.from({length:36}, (_,i)=>({cpu:i!==33,ms:i}));
  const ids = jobs.map((_,i)=>i);
  assert.equal(ctl.pick(jobs,ids.slice(1),[0]),1);
  assert.equal(ctl.pick(jobs,ids.slice(2),[0]),33);
  assert.equal(ctl.pick(jobs,[34,33],[]),34);
});

test('one-second occupancy proxy, completion gate, age, cooldown and emergency drain', () => {
  const ctl = new Joint('joint');
  ctl.observe(0,2);
  ctl.observe(610,1);
  const tick = (s,n,done,age=0,memory=.2)=>ctl.tick(s*1000,n,done,age,memory);
  assert.equal(tick(1,2,1),2);
  assert.equal(tick(2,2,1),3);
  assert.equal(tick(3,3,2,.35),3);
  assert.equal(tick(4,3,3,.35),1);
  assert.equal(tick(6,2,4),1);
  assert.equal(tick(7,1,4),2);
  assert.equal(tick(8,2,4,0,.78),1);
  assert.equal(tick(10,1,4),1);
});
