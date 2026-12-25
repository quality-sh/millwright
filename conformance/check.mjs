import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const traceDir = process.argv[2] || 'conformance/runs/bloodwright-virtual';
const paths = [
  'ordered', 'parallel', 'retry', 'exhaust', 'serial-group',
  'fixtures', 'fixture-failure', 'teardown-failure', 'context',
  'timeout', 'worker-crash', 'max-failures',
];

const all = Object.fromEntries(
  paths.map(p => [
    p,
    readFileSync(`${traceDir}/${p}.jsonl`, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse),
  ]),
);
const summaries = JSON.parse(readFileSync(`${traceDir}/reference-summary.json`, 'utf8'));

const kind = (events, k) => events.filter(e => e.type === k);
const bodies = e => kind(e, 'body');
const ends = e => kind(e, 'end');
const names = e => e.map(x => x.name);
const statuses = e => ends(e).map(x => [x.name, x.retry, x.status]);
const subevents = e => e.filter(x => ['fixture', 'body'].includes(x.type)).map(x => x.name);
const check = (expr, msg) => assert.ok(expr, msg);

const rules = [
  ['PW-001', 'ordered', e => {
    assert.deepEqual(names(bodies(e)), ['first', 'second']);
    assert.deepEqual(bodies(e).map(x => x.counter), [1, 2]);
    check(bodies(e)[0].worker === bodies(e)[1].worker, 'same virtual worker expected');
    // Ratified Provenance resolution res_worker_index_zero_based: workerIndex starts at 0
    assert.equal(bodies(e)[0].worker, 0, 'workerIndex must be zero-based');
  }, e => { const b = bodies(e); [b[0].name, b[1].name] = ['second', 'first']; }],

  ['PW-002', 'parallel', e => {
    const b = bodies(e);
    assert.equal(b.length, 2);
    check(b.every(x => x.counter === 1), 'module state leaked');
    assert.equal(new Set(b.map(x => x.worker)).size, 2);
    assert.equal(new Set(b.map(x => x.slot)).size, 2);
    check(b.every(x => x.slot >= 0 && x.slot < 2), 'invalid slot');
    check(
      e.findIndex(x => x.type === 'body_end') > Math.max(...e.map((x, i) => (x.type === 'body' ? i : -1))),
      'both bodies should overlap in this two-task fixture',
    );
  }, e => { bodies(e)[1].counter = 2; }],

  ['PW-003', 'retry', e => {
    const b = bodies(e).filter(x => x.name === 'flaky');
    assert.deepEqual(b.map(x => x.retry), [0, 1]);
    check(b[0].worker !== b[1].worker, 'retry reused failed worker identity');
    assert.equal(b[0].slot, b[1].slot);
    assert.deepEqual(b.map(x => x.counter), [1, 1]);
    assert.deepEqual(statuses(e), [['flaky', 0, 'failed'], ['flaky', 1, 'passed'], ['after', 0, 'passed']]);
  }, e => { const b = bodies(e).filter(x => x.name === 'flaky'); b[1].worker = b[0].worker; }],

  ['PW-004', 'exhaust', e => {
    assert.deepEqual(statuses(e), [['always-fail', 0, 'failed'], ['always-fail', 1, 'failed']]);
    assert.equal(e.at(-1).status, 'failed');
  }, e => { ends(e).at(-1).status = 'passed'; }],

  ['PW-005', 'serial-group', e => {
    assert.deepEqual(bodies(e).map(x => [x.name, x.retry]), [['a', 0], ['b', 0], ['a', 1], ['b', 1], ['c', 1]]);
    assert.deepEqual(statuses(e), [
      ['a', 0, 'passed'], ['b', 0, 'failed'], ['c', 0, 'skipped'],
      ['a', 1, 'passed'], ['b', 1, 'passed'], ['c', 1, 'passed'],
    ]);
  }, e => { e.splice(e.findIndex(x => x.type === 'body' && x.name === 'b') + 1, 0, { type: 'body', name: 'c', retry: 0 }); }],

  ['PW-006', 'fixtures', e => {
    const f = names(kind(e, 'fixture'));
    assert.equal(f.filter(x => x === 'worker_setup').length, 1);
    assert.equal(f.filter(x => x === 'worker_teardown').length, 1);
    check(bodies(e).every(x => x.dependent === 'worker'), 'incorrect fixture value');
  }, e => { e.push({ type: 'fixture', name: 'worker_setup' }); }],

  ['PW-007', 'fixtures', e => {
    assert.deepEqual(subevents(e), [
      'worker_setup', 'dependency_setup', 'dependent_setup', 'one', 'dependent_teardown', 'dependency_teardown',
      'dependency_setup', 'dependent_setup', 'two', 'dependent_teardown', 'dependency_teardown', 'worker_teardown',
    ]);
  }, e => { const d = kind(e, 'fixture').find(x => x.name === 'dependent_teardown'); d.name = 'dependency_teardown'; }],

  ['PW-008', 'fixture-failure', e => {
    assert.deepEqual(subevents(e), ['outer_setup', 'broken_setup', 'outer_teardown']);
    assert.deepEqual(statuses(e), [['setup-fail', 0, 'failed']]);
    check(ends(e)[0].errors.some(s => s.includes('intentional fixture failure')), 'wrong failure reason');
  }, e => { e.splice(e.length - 2, 0, { type: 'body', name: 'setup-fail' }); }],

  ['PW-009', 'teardown-failure', e => {
    assert.deepEqual(subevents(e), ['outer_setup', 'inner_setup', 'teardown-fail', 'inner_teardown', 'outer_teardown']);
    assert.deepEqual(statuses(e), [['teardown-fail', 0, 'failed']]);
    check(ends(e)[0].errors.some(s => s.includes('intentional teardown failure')), 'wrong failure reason');
  }, e => { e.splice(e.findIndex(x => x.type === 'fixture' && x.name === 'outer_teardown'), 1); }],

  ['PW-010', 'context', e => {
    const b = bodies(e);
    assert.equal(b[0].local, 'set');
    assert.equal(b[0].session, 'set');
    check(b[0].cookie.includes('sentinel=set'), 'write control failed');
    check(b[1].sameBrowser, 'fixture must exercise isolation within a shared browser');
    assert.equal(b[1].local, null);
    assert.equal(b[1].session, null);
    assert.equal(b[1].cookie, '');
  }, e => { bodies(e)[1].local = 'set'; }],

  ['PW-011', 'context', e => {
    const i = e.findIndex(x => x.type === 'context_closed' && x.name === 'write');
    check(i >= 0 && i < e.findIndex(x => x.type === 'body' && x.name === 'read'), 'previous context did not close before next body');
  }, e => { e.splice(e.findIndex(x => x.type === 'context_closed'), 1); }],

  ['PW-012', 'timeout', e => {
    assert.deepEqual(statuses(e), [['timeout', 0, 'timedOut']]);
    assert.deepEqual(subevents(e), ['setup', 'timeout', 'teardown']);
    check(ends(e)[0].errors.some(s => s.includes('timeout of 200ms')), 'wrong failure reason');
    assert.equal(e.at(-1).status, 'failed');
  }, e => { ends(e)[0].status = 'passed'; }],

  ['PW-013', 'worker-crash', e => {
    assert.deepEqual(statuses(e), [['worker-crash', 0, 'failed'], ['worker-crash', 1, 'passed'], ['healthy-after', 0, 'passed']]);
    check(ends(e)[0].worker !== ends(e)[1].worker, 'reused crashed worker');
    check(ends(e)[0].errors.some(s => s.includes('exited unexpectedly')), 'wrong crash result');
  }, e => { ends(e)[0].status = 'passed'; }],

  ['PW-014', 'max-failures', e => {
    assert.deepEqual(names(bodies(e)), ['fail-fast']);
    assert.deepEqual(statuses(e), [['fail-fast', 0, 'failed']]);
    assert.equal(e.at(-1).status, 'failed');
  }, e => { e.splice(e.length - 1, 0, { type: 'body', name: 'must-not-run' }); }],

  ['PW-015', '*', allTraces => {
    for (const [name, e] of Object.entries(allTraces)) {
      const active = new Map();
      const ended = new Set();
      const bound = e.find(x => x.type === 'run_begin').workers;
      for (const x of e) {
        const key = `${x.name}@${x.retry}`;
        if (x.type === 'begin') {
          check(!active.has(key) && !ended.has(key), `${name}: duplicate attempt begin`);
          active.set(key, x);
          const real = [...active.values()].filter(z => z.worker >= 0);
          check(real.length <= bound, `${name}: concurrency over limit`);
          assert.equal(real.length, new Set(real.map(z => z.slot)).size, `${name}: concurrently duplicated slot`);
        } else if (x.type === 'end') {
          check(active.has(key) && !ended.has(key), `${name}: orphan/duplicate attempt end`);
          active.delete(key);
          ended.add(key);
        }
      }
      assert.equal(active.size, 0, `${name}: attempt without terminal report`);
      assert.equal(kind(e, 'run_end').length, 1, `${name}: run terminal reports`);
    }
  }, allTraces => { const e = allTraces.retry; e.splice(e.length - 1, 0, structuredClone(ends(e)[0])); }],
];

for (const s of summaries) {
  assert.equal(s.exit, s.expected, `${s.name}: unexpected exit (${s.exit} vs ${s.expected})`);
  assert.equal(all[s.name].at(-1).status, s.expected === 0 ? 'passed' : 'failed', `${s.name}: unexpected run verdict`);
}

const report = [];
for (const [id, name, run, mutate] of rules) {
  const input = name === '*' ? all : all[name];
  let pass = false;
  let reason = null;
  let mutantRejected = false;
  let mutantReason = null;
  try { run(input); pass = true; } catch (e) { reason = e.message; }
  const mutant = structuredClone(input);
  mutate(mutant);
  try { run(mutant); } catch (e) { mutantRejected = true; mutantReason = e.message; }
  report.push({ id, case: name, pass, reason, mutantRejected, mutantReason });
  console.log(`  ${id} ${pass ? 'PASS' : 'FAIL'} ${mutantRejected ? '(mutant rejected)' : '(MUTANT ESCAPED!)'}${reason ? ' -> ' + reason : ''}`);
}

writeFileSync(`${traceDir}/verification.json`, JSON.stringify({ traceDir, report }, null, 2) + '\n');
const passed = report.filter(x => x.pass && x.mutantRejected).length;
console.log(`Summary [${traceDir}]: ${passed}/${rules.length} obligations witnessed with rejected trace mutants`);
if (passed !== rules.length)
  process.exitCode = 1;
