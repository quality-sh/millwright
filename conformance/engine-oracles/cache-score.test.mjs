import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { verifyCache } from './cache-score.mjs'

const floor = {
  inventory: createHash('sha256').update('miss\nprivate\nsetup').digest('hex'),
  controls: { private: 'B' },
  pass: ['private'], yes: [], setup_fail: ['setup']
}

function trace() {
  const response = n => [200, { 'server-request-count': String(n) }]
  return {
    client: [1, 2].map(n => ({ req: ['GET', '', { 'req-num': String(n) }], res: response(n) })),
    origin: [1, 2].map(n => ({ n, method: 'GET', res: response(n) }))
  }
}

function report() {
  return {
    controls: { private: { expected: 'B', observed: 'B' } },
    rows: [
      { id: 'private', status: 'pass', result: true },
      { id: 'miss', status: 'fail', result: ['Assertion', 'Response 2 does not come from cache'] },
      { id: 'setup', status: 'setup_fail', result: ['Setup', 'Response 2 does not come from cache'] }
    ],
    traces: { private: trace(), miss: trace(), setup: trace() }
  }
}

test('a measured miss may improve to a hit without a second origin request', () => {
  const data = report()
  verifyCache(data, floor)
  data.traces.miss.origin.pop()
  data.traces.miss.client[1].res = data.traces.miss.client[0].res
  data.rows[1] = { id: 'miss', status: 'pass', result: true }
  verifyCache(data, floor)
})

test('a disconnect needs origin evidence and cannot hide a replay', () => {
  const data = report()
  const { client, origin } = data.traces.miss
  client[1].res = [502, {}]
  origin[1].disconnect = true
  verifyCache(data, floor)
  origin.push(origin[1])
  assert.throws(() => verifyCache(data, floor), /repeated origin request/)
})

for (const [name, mutate, error] of [
  ['empty origin', d => { d.traces.setup.origin = [] }, /Missing origin evidence/],
  ['pass swap', d => { d.rows[0].id = 'miss'; d.rows[1].id = 'private' }, /Lost cache pass/],
  ['duplicate', d => { d.rows[1] = d.rows[0] }, /cache inventory/],
  ['control drift', d => { d.controls.private = { expected: 'A', observed: 'A' } }, /Cache control/],
  ['abort', d => { d.rows[1].status = 'harness_fail' }, /Invalid outcome/],
  ['transport error', d => { d.rows[1].result = ['TypeError', 'fetch failed'] }, /Invalid failure/],
  ['missing response', d => { delete d.traces.miss.client[1].res }, /Missing response/],
  ['wrong status', d => { d.traces.miss.client[1].res[0] = 502 }, /Wrong response status/],
  ['second request 502', d => {
    d.traces.miss.origin.pop()
    d.traces.miss.client[1].res = [502, {}]
  }, /Unattributed response/],
  ['second request 409', d => {
    d.traces.setup.origin.pop()
    d.traces.setup.client[1].res = [409, {}]
  }, /Unattributed response/]
]) {
  test(`rejects ${name}`, () => {
    const data = report()
    mutate(data)
    assert.throws(() => verifyCache(data, floor), error)
  })
}
