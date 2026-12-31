import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import test from 'node:test'
import { watchCache } from './cache-watch.mjs'

test('a stalled oracle reports unfinished requests, including state collection after a verdict', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const snapshots = []
  const traces = {
    pendingConfig: { client: [] },
    pendingResponse: { client: [{ req: ['GET', '/private'] }] },
    pendingState: { client: [{ res: [200] }] },
    complete: { client: [{ res: [200] }], origin: [{ n: 1 }] }
  }
  const stalled = watchCache(() => new Promise(() => {}), () => traces, s => snapshots.push(s))
  t.mock.timers.tick(150000)
  await assert.rejects(stalled, /Cache oracle stalled/)
  assert.deepEqual(snapshots, [{
    started: 4,
    pending: { pendingConfig: 'no-request', pendingResponse: 'no-response', pendingState: 'response-recorded' }
  }])
})

test('a healthy oracle stops the deadline after the last case', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const done = Promise.withResolvers()
  const healthy = watchCache(() => done.promise, () => ({}), assert.fail)
  t.mock.timers.tick(100000)
  channel('undici:request:create').publish({})
  t.mock.timers.tick(100000)
  done.resolve()
  await healthy
  t.mock.timers.tick(150000)
})

test('recurring stalled requests cannot consume the job deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const snapshots = []
  const done = Promise.withResolvers()
  const stalled = watchCache(() => done.promise, () => ({}), s => snapshots.push(s))
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(120000)
    channel('undici:request:create').publish({})
  }
  done.resolve()
  await assert.rejects(stalled, /Cache oracle exceeded/)
  assert.equal(snapshots.length, 1)
})
