import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Reporter from './reporter.cjs';

test('shadow events record receipt time, case and operation without error contents', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-'));
  t.after(() => rmSync(dir, { recursive: true }));
  process.env.MW_RESULT = join(dir, 'run');
  process.env.MW_SHADOW = '1';
  const reporter = new Reporter();
  const item = { id: 'id', title: 'case', repeatEachIndex: 0 };
  const result = { parallelIndex: 1, retry: 0, status: 'failed', startTime: new Date(1),
    duration: 30001, errors: [Error('page.goto: Timeout 30000ms exceeded. private')] };
  reporter.onTestBegin(item, result);
  reporter.onTestEnd(item, result);
  const data = readFileSync(process.env.MW_RESULT + '.events', 'utf8');
  const [begin, end] = data.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(begin.title, 'case');
  assert.ok(begin.received >= begin.begin && end.received >= begin.received);
  assert.equal(end.diagnostic.operation, 'page.goto');
  assert.doesNotMatch(data, /private/);
});
