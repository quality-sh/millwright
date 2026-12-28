import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';
import { detectResourceBudget } from './cgroup.mjs';

// @provenance verification: examples
// @provenance rule: rule_mw_cpu_roots
// @provenance rule: rule_mw_packed_budget
test('auto roots respect the smaller of CPU quota and affinity', t => {
  t.mock.method(os, 'cpus', () => Array(8));
  const files = { '/proc/self/status': 'Cpus_allowed_list: 2,3' };
  t.mock.method(fs, 'readFileSync', path => files[path] ?? 'max');
  assert.equal(detectResourceBudget().recommendedRoots, 1);
  assert.equal(detectResourceBudget().packedRendererLimit, 4);
  files['/proc/self/status'] = 'Cpus_allowed_list: 0-7';
  for (const [quota, roots] of [[1, 1], [2, 1], [2.5, 2], [4, 2], [8, 4]]) {
    files['/sys/fs/cgroup/cpu.max'] = `${quota * 100000} 100000`;
    assert.equal(detectResourceBudget().recommendedRoots, roots);
    assert.equal(detectResourceBudget().packedRendererLimit, quota >= 4 ? 8 : 4);
  }
});
