import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import baseline from './baseline.json' with { type: 'json' }
import cacheBaseline from './cache-baseline.json' with { type: 'json' }
import { existsSync, readFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

const root = process.argv[2]
const load = file => JSON.parse(readFileSync(`${root}/${file}`, 'utf8'))
const count = (rows, test) => rows.filter(test).length
const passed = t => t.status === 'passed'
const snippet = text => stripVTControlCharacters(text ?? '').replace(/\s+/g, ' ').slice(0, 400)

function collect(arm) {
  const cases = new Map()
  function visit(suite, path = []) {
    for (const spec of suite.specs) {
      assert(!cases.has(spec.id), spec.id)
      assert.equal(spec.tests.length, 1)
      const test = spec.tests[0]
      assert.equal(test.results.length, 1)
      const result = test.results[0]
      cases.set(spec.id, {
        name: `${spec.file}:${spec.line} › ${[...path, spec.title].join(' › ')}`,
        status: result.status, expected: test.expectedStatus,
        error: snippet(result.status === 'timedOut' && result.errors[1]?.message
          ? result.errors[1].message : result.error?.message ?? result.error?.value)
      })
    }
    for (const child of suite.suites ?? []) visit(child, [...path, child.title])
  }
  for (let i = 1; i <= 12; i++) {
    if (arm === 'candidate' && !existsSync(`${root}/evidence-${i}/candidate.json`) &&
        !load(`evidence-${i}/oracle.json`).suites.length) continue
    const report = load(`evidence-${i}/${arm}.json`)
    assert.deepEqual(report.errors, [])
    assert.equal(report.config.shard.current, i)
    assert.equal(report.config.shard.total, 12)
    report.suites.forEach(s => visit(s))
  }
  return cases
}

function compare() {
  const oracle = collect('oracle')
  const candidate = collect('candidate')
  assert.equal(oracle.size, 2716, 'Incomplete pinned suite')
  assert.equal(oracle.size, candidate.size)
  const inventory = createHash('sha256').update([...candidate.keys()].sort().join('\n')).digest('hex')
  assert.equal(inventory, baseline.inventory, 'Unexpected pinned browser inventory')
  const lost = []
  const pairs = Array.from(oracle, ([id, a]) => {
    const b = candidate.get(id)
    assert.equal(a.name, b.name)
    if (!passed(b) && (passed(a) || !baseline.gaps.includes(id))) lost.push(a.name)
    return { a, b }
  })
  for (const scope of ['page/', 'library/', '']) {
    const group = pairs.filter(({ a }) => a.name.startsWith(scope))
    const baseline = count(group, ({ a }) => passed(a))
    const shared = count(group, ({ a, b }) => passed(a) && passed(b))
    console.log(scope || 'all', group.length, baseline, count(group, ({ b }) => passed(b)),
      shared, `${(100 * shared / baseline).toFixed(3)}%`)
    for (const arm of ['a', 'b']) console.log(arm, totals(group.map(p => p[arm])))
  }
  for (const { a, b } of pairs) {
    if (a.status !== b.status || a.expected !== b.expected ||
        (b.status !== 'skipped' && b.status !== b.expected)) {
      console.log(a.name, a.status, '→', b.status, b.error || a.error)
    }
  }
  assert.equal(lost.length, 0, `Lost live or pinned browser passes (run ${baseline.run}): ${lost.join(', ')}`)
}

function totals(rows) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.status)).map(([k, v]) => [k, v.length]))
}

function verifyCache({ rows, controls, traces }) {
  const ids = rows.map(r => r.id).sort()
  const digest = createHash('sha256').update(ids.join('\n')).digest('hex')
  assert.equal(digest, cacheBaseline.inventory, 'Unexpected cache inventory')
  assert.deepEqual(Object.keys(traces).sort(), ids)
  assert.deepEqual(Object.keys(controls).sort(), Object.keys(cacheBaseline.controls).sort())
  for (const [name, expected] of Object.entries(cacheBaseline.controls)) {
    assert.deepEqual(controls[name], { expected, observed: expected }, `Cache control: ${name}`)
  }
  for (const { id, status, result } of rows) {
    assert.ok(traces[id].client?.length, `Missing client evidence: ${id}`)
    assert.equal(traces[id].origin?.[0]?.n, 1, `Missing origin evidence: ${id}`)
    assert.ok(['pass', 'fail', 'optional_fail', 'yes', 'no', 'setup_fail', 'harness_fail'].includes(status),
      `Invalid cache outcome: ${id} (${status})`)
    assert.equal(result === true, status === 'pass' || status === 'yes', `Inconsistent result: ${id}`)
    if (cacheBaseline.pass.includes(id)) assert.equal(status, 'pass', `Lost cache pass: ${id}`)
    if (cacheBaseline.yes.includes(id)) assert.equal(status, 'yes', `Lost cache observation: ${id}`)
    if (status === 'setup_fail' || status === 'harness_fail') {
      assert.ok(cacheBaseline[status].includes(id), `New ${status}: ${id}`)
    }
  }
}

function cache(file) {
  const report = load(file)
  verifyCache(report)
  const { rows, controls, traces } = report
  console.log('controls', controls)
  const groups = {
    'Cache-Control': r => r.suite.startsWith('cc-'),
    Vary: r => r.suite.startsWith('vary'),
    ETag: r => r.suite === 'conditional-inm',
    Authorization: r => r.suite === 'auth',
    Cookie: r => /cookie/i.test(r.id),
    '304 updates': r => r.suite === 'update304',
    'POST invalidation': r => r.suite === 'invalidation' && /POST/i.test(r.id),
    Age: r => r.suite === 'age-parse' || r.id.startsWith('other-age-'),
    Expires: r => r.suite.startsWith('expires'),
    Pragma: r => r.suite === 'pragma',
    All: () => true
  }
  const miss = r => /does not come from cache/.test(r.result[1])
  for (const [label, include] of Object.entries(groups)) {
    const subset = rows.filter(include)
    console.log(label, ...['pass', 'fail', 'optional_fail', 'yes', 'no', 'setup_fail', 'harness_fail', 'retry']
      .map(k => count(subset, r => r.status === k)), count(subset, miss))
  }
  console.log('miss breakdown', totals(rows.filter(miss)))
  for (const r of rows) {
    const reused = traces[r.id].client.some((c, i) => Number(c.res?.[1]['server-request-count']) < i + 1)
    if (reused || (r.status === 'fail' && !miss(r))) console.log(r.id, r.result)
  }
}

if (process.argv[3] !== 'cache') compare()
cache(process.argv[3] === 'cache' ? 'cache.json' : 'evidence-cache/cache.json')
