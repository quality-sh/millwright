import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, decode } from './score.mjs';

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
