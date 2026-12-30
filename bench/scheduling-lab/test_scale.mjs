import {test} from 'node:test';
import assert from 'node:assert/strict';
import {replay} from './hybrid-scale.mjs';

test('evaluation respects sequential phases and server contention invisible to the planner', () => {
  const queue = [0,1].map(i=>({key:`job-${i}`,cpu:false,ms:1,local:2,service:3,delay:4}));
  // Two jobs share the one local core for four ms, wait independently
  // for four, then share the one server for six.
  assert.equal(replay(queue,'fifo',2,1).ms,14);
  assert.equal(replay(queue,'fifo',2,2).ms,11);
  assert.equal(replay(queue,'fifo',1,1).ms,18);
});

test('no scheduling policy may bypass a predecessor or exclusive lock', () => {
  const base = {key:'api',cpu:false,ms:1,local:1,service:1,delay:8};
  const queue = [{...base,after:1},{...base,lock:'a'},{...base,lock:'a',after:0}];
  for (const mode of ['fifo','greedy','planned','hybrid']) {
    const result = replay(queue,mode,3,3);
    assert.deepEqual(result.order,[1,0,2]);
    assert.equal(result.ms,30);
  }
});
