import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import baseline from './cache-baseline.json' with { type: 'json' }

function verifyTrace(id, { client, origin }) {
  assert.ok(Array.isArray(client) && client.length, `Missing client evidence: ${id}`)
  assert.ok(Array.isArray(origin) && origin[0]?.n === 1, `Missing origin evidence: ${id}`)
  let seen = 0
  for (const [i, { req, res }] of client.entries()) {
    const exchange = `${id} request ${i + 1}`
    assert.equal(req[2]['req-num'], String(i + 1), `Bad request number: ${exchange}`)
    assert.ok(res, `Missing response: ${exchange}`)
    const next = origin[seen]
    if (next?.n === i + 1) {
      seen++
      assert.equal(next.method, req[0], `Wrong origin method: ${exchange}`)
      assert.equal(next.res[1]['server-request-count'], String(seen), `Bad origin count: ${exchange}`)
      if (next.disconnect === true) {
        assert.equal(res[0], 502, `Expected disconnect: ${exchange}`)
        continue
      }
    }
    const count = Number(res[1]['server-request-count'])
    assert.ok(Number.isInteger(count) && count > 0 && count <= seen, `Unattributed response: ${exchange}`)
    const source = origin[count - 1]
    assert.ok(!source.disconnect && source.res[0] === res[0], `Wrong response status: ${exchange}`)
  }
  assert.equal(seen, origin.length, `Extra or repeated origin request: ${id}`)
}

function verifyOutcome({ id, status, result }, floor) {
  if (floor.pass.includes(id)) assert.equal(status, 'pass', `Lost cache pass: ${id}`)
  if (floor.yes.includes(id)) assert.equal(status, 'yes', `Lost cache observation: ${id}`)
  if (status === 'pass' || status === 'yes') {
    assert.equal(result, true, `Inconsistent result: ${id}`)
    return
  }
  assert.ok(['fail', 'optional_fail', 'no', 'setup_fail'].includes(status), `Invalid outcome: ${id} (${status})`)
  if (status === 'setup_fail') assert.ok(floor.setup_fail.includes(id), `New setup failure: ${id}`)
  assert.ok(Array.isArray(result) && result[0] === (status === 'setup_fail' ? 'Setup' : 'Assertion')
    && typeof result[1] === 'string' && result[1] !== 'retry', `Invalid failure: ${id}`)
}

export function verifyCache({ rows, controls, traces }, floor = baseline) {
  const ids = rows.map(r => r.id).sort()
  const digest = createHash('sha256').update(ids.join('\n')).digest('hex')
  assert.equal(digest, floor.inventory, 'Unexpected cache inventory')
  assert.deepEqual(Object.keys(traces).sort(), ids)
  assert.deepEqual(Object.keys(controls).sort(), Object.keys(floor.controls).sort())
  for (const [name, expected] of Object.entries(floor.controls)) {
    assert.deepEqual(controls[name], { expected, observed: expected }, `Cache control: ${name}`)
  }
  for (const row of rows) {
    verifyOutcome(row, floor)
    verifyTrace(row.id, traces[row.id])
  }
}
