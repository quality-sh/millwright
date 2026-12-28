import assert from 'node:assert/strict';

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_exit_containment
export function verifyWorkerCrashContainment(statuses, ends) {
  assert.deepEqual(statuses, [['worker-crash', 0, 'failed'], ['worker-crash', 1, 'passed'], ['healthy-after', 0, 'passed']]);
  assert.ok(ends[0].worker !== ends[1].worker, 'reused crashed worker');
  assert.ok(ends[0].errors.some(s => s.includes('exited unexpectedly')), 'wrong crash result');
}
