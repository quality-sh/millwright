import {test} from 'node:test';
import assert from 'node:assert/strict';
import {interleave, counters, choose} from './mix.mjs';

test('alternate source hints without losing jobs or assuming unknown calls are API work', () => {
  const hints = [{script:1}, {script:2}, {}, {api:1}, {api:1,script:1}, {api:1}];
  assert.deepEqual(interleave([0,1,2,3,4,5],hints), [0,3,2,1,4,5]);
  assert.deepEqual(interleave([3,5,1,0],hints), [3,1,5,0]);
});

test('CDP seconds are cumulative, reset counters cannot mean negative work', () => {
  const snap = value => ['TaskDuration','ScriptDuration','LayoutDuration','RecalcStyleDuration']
    .map(name=>({name,value}));
  assert.equal(counters(snap(1),snap(1.25)).TaskDuration, 250);
  assert.throws(()=>counters(snap(1),snap(.1)));
  assert.throws(()=>counters([],snap(1)));
});

test('respect the ready set and avoid stacking CPU work while a browser is running', () => {
  const hints = [{script:1}, {script:1}, {api:1}, {api:1}];
  const costs = [30,90,60,70];
  assert.equal(choose([1,2,3], [0], hints, costs), 3);
  assert.equal(choose([1,2,3], [0], hints), 2);
  assert.equal(choose([0,2], [3], hints, costs), 0);
  assert.equal(choose([2], [0,3], hints, costs), 2);
});
