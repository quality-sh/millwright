import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const report = JSON.parse(readFileSync(join(process.env.CACHE_REPORT, 'cache.json')))
const scorer = fileURLToPath(new URL('score.mjs', import.meta.url))

function score(t, mutate) {
  const directory = mkdtempSync(join(tmpdir(), 'cache-score-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const data = structuredClone(report)
  mutate(data)
  writeFileSync(join(directory, 'cache.json'), JSON.stringify(data))
  const result = spawnSync(process.execPath, [scorer, directory, 'cache'], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  return result.stderr
}

test('a missing origin exchange fails even when the setup failure count is unchanged', t => {
  assert.match(score(t, ({ rows, traces }) => {
    const row = rows.find(r => r.status === 'setup_fail')
    row.result = ['Setup', 'Response 1 status is 409, not 200']
    traces[row.id].origin = []
  }), /Missing origin evidence/)
})

test('an equal-count pass swap loses a protected cache case', t => {
  assert.match(score(t, ({ rows }) => {
    const pass = rows.find(r => r.status === 'pass')
    const fail = rows.find(r => r.status === 'fail')
    for (const key of ['status', 'result']) [pass[key], fail[key]] = [fail[key], pass[key]]
  }), /Lost cache pass/)
})

test('a duplicate cannot replace a measured case', t => {
  assert.match(score(t, ({ rows }) => { rows[1] = rows[0] }), /cache inventory/)
})

test('the report cannot redefine a private response as a public hit', t => {
  assert.match(score(t, ({ controls }) => {
    controls.private = { expected: 'A', observed: 'A' }
  }), /Cache control: private/)
})

test('a new harness abort is not a conformance failure', t => {
  assert.match(score(t, ({ rows }) => {
    const row = rows.find(r => r.status === 'fail')
    row.status = 'harness_fail'
    row.result = ['AbortError', 'This operation was aborted']
  }), /New harness_fail/)
})
