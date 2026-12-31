import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { watchCache } from './cache-watch.mjs'

const { CACHE, BIN, OUT } = process.env
process.chdir(CACHE)
assert.equal(execFileSync('git', ['rev-parse', 'HEAD']).toString().trim(), '39450150029596b5da5bb4a380d91e06c9844faa')
const { default: suites } = await import(`${CACHE}/tests/index.mjs`)
const { runTests, getResults, getTraces } = await import(`${CACHE}/test-engine/client/runner.mjs`)
const { resultTypes, determineTestResult } = await import(`${CACHE}/test-engine/lib/results.mjs`)
mkdirSync(OUT, { recursive: true })
const children = []
async function start(cmd, args, env = {}) {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(child)
  const lines = createInterface({ input: child.stdout })
  return (await once(lines, 'line', { signal: AbortSignal.timeout(10000) }))[0]
}

async function probes(base) {
  const results = {}
  for (const [name, cc, extra, first, second] of [
    ['public hit'],
    ['private', 'private, max-age=60'],
    ['conflict', 'public, private, max-age=60'],
    ['no-store', 'public, no-store, max-age=60'],
    ['no-cache', 'public, no-cache, max-age=60'],
    ['expired', 'public, max-age=0'],
    ['Age', 'public, max-age=60', { Age: '120' }],
    ['Authorization', 'max-age=60', {}, { Authorization: 'Bearer A' }],
    ['Cookie', undefined, {}, { Cookie: 'id=A' }, { Cookie: 'id=B' }],
    ['Set-Cookie', undefined, { 'Set-Cookie': 'id=A' }],
    ['Vary', undefined, { Vary: 'X-User' }, { 'X-User': 'A' }, { 'X-User': 'B' }],
    ['encoding', undefined, { Vary: 'Accept-Encoding' }, { 'Accept-Encoding': 'identity' }, { 'Accept-Encoding': 'gzip' }],
    ['POST']
  ]) {
    const key = crypto.randomUUID()
    const config = ['A', 'B', 'C'].map(response_body => ({
      response_body, response_headers: Object.entries({ 'Cache-Control': cc ?? 'public, max-age=60', ...extra })
    }))
    const setup = await fetch(`${base}/config/${key}`, { method: 'PUT', body: JSON.stringify(config) })
    assert.equal(setup.status, 201)
    const read = async (n, headers, method = 'GET') => {
      const res = await fetch(`${base}/test/${key}/bundle.js`, { method, headers: { ...headers, 'Req-Num': String(n), Connection: 'close' } })
      assert.equal(res.status, 200)
      return res.text()
    }
    assert.equal(await read(1, first), 'A')
    if (name === 'POST') assert.equal(await read(2, {}, 'POST'), 'B')
    const observed = await read(name === 'POST' ? 3 : 2, second)
    const expected = name === 'public hit' ? 'A' : name === 'POST' ? 'C' : 'B'
    results[name] = { expected, observed }
  }
  return results
}

try {
  const line = await start(process.execPath, ['test-engine/server/server.mjs'], {
    npm_config_port: '0', npm_config_protocol: 'http', npm_config_pidfile: `${OUT}/origin.pid`
  })
  const origin = `http://127.0.0.1:${line.match(/:(\d+)\/$/)[1]}`
  const { reverse } = JSON.parse(await start(`${BIN}/mw-asset-proxy`, ['--asset-cache', `--sut-origin=${origin}`]))
  const base = reverse.replace(/\/$/, '')
  const controls = await watchCache(async () => {
    const controls = await probes(base)
    console.table(controls)
    await runTests(suites, false, base)
    return controls
  }, getTraces, snapshot => {
    console.error('Cache progress', snapshot)
    writeFileSync(`${OUT}/cache-progress.json`, JSON.stringify(snapshot))
  })
  const results = getResults()
  const rows = suites.flatMap(s => s.tests.filter(t => !t.browser_only).map(t => {
    const verdict = determineTestResult(suites, t.id, results, false)
    return { suite: s.id, id: t.id, name: t.name, result: results[t.id],
      status: Object.keys(resultTypes).find(k => resultTypes[k] === verdict) }
  }))
  writeFileSync(`${OUT}/cache.json`, JSON.stringify({ controls, rows, traces: getTraces() }))
  console.table(Object.entries(Object.groupBy(rows, r => r.status)).map(([status, a]) => ({ status, count: a.length })))
  assert.equal(rows.length, Object.keys(results).length)
  assert.ok(Object.values(controls).every(c => c.expected === c.observed))
} finally {
  for (const child of children) child.kill()
}
