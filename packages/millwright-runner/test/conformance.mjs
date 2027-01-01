import {read} from './read.mjs';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
const root = resolve('../../conformance');
const out = resolve('evidence', new Date().toISOString());
mkdirSync(out, { recursive: true });
console.log(out);
function artifactWitness(results) {
  const pass = results.find((r) => r.title.startsWith('artifact-pass'));
  const fail = results.find((r) => r.title.startsWith('artifact-fail'));
  const names = (r) =>
    r.attachments
      .map((a) => a.name)
      .sort()
      .join(',');
  return (
    pass?.status === 'passed' &&
    fail?.status === 'failed' &&
    names(pass) === 'trace' &&
    names(fail) === 'error-context,screenshot,trace'
  );
}
function afterEachSkipWitness({ results, errors, suites }) {
  const [result] = results;
  return errors.length === 0 && results.length === 1 &&
    suites[0].specs[0].tests[0].expectedStatus === 'skipped' &&
    result.status === 'skipped' && result.errors.length === 0 &&
    result.annotations.some(a => a.type === 'skip' && a.description === 'body completed before afterEach');
}
function checkAdditional(name, run) {
  if (!run.stdout) {
    return false;
  }
  const report = read(run.stdout);
  const { results } = report;
  if (name === 'artifacts-isolation') {
    return run.status === 1 && artifactWitness(results);
  }
  if (name === 'defect4-aftereach-skip') {
    return run.status === 0 && afterEachSkipWitness(report);
  }
  return run.status === 0 && results.length > 0 && results.every((r) => r.status === 'passed');
}
function invoke(name, config, flags, extra = {}) {
  const env = { ...process.env, TMPDIR: out, TRACE_PATH: join(out, name + '.jsonl'), ...extra };
  const extension = name === 'realworld-ts-pom' ? 'ts' : 'js';
  const run = spawnSync(
    process.execPath,
    [
      ...(process.env.MW_CLI ? [process.env.MW_CLI, 'test'] : ['src/runner.ts']),
      '-c',
      join(root, config),
      `${name}.spec.${extension}`,
      '--output',
      join(out, name),
      ...flags,
    ],
    { encoding: 'utf8', env, timeout: 45000 },
  );
  writeFileSync(join(out, name + '.log'), run.stdout + run.stderr + String(run.error ?? ''));
  if (config === 'playwright-millwright.config.mjs' && !checkAdditional(name, run)) {
    process.exitCode = 1;
  }
  console.log(name, run.status);
  return run.status;
}
if (process.argv.includes('--additional')) {
  for (const name of [
    'artifacts-isolation',
    'browser-crash-recovery',
    'defect4-aftereach-skip',
    'fast-headless',
    'realworld-ts-pom',
    'security',
    'timewarp',
    'virtual-isolation',
    'work-steal-skewed',
  ]) {
    const args = ['--reporter=json'];
    if (name === 'realworld-ts-pom') args.push('--grep', ' (process\\.chdir|context-only)');
    if (name === 'fast-headless') {
      args.push('--fast-headless');
    }
    const extra = name === 'timewarp' ? { MW_TIMEWARP_FACTOR: '10' } : {};
    invoke(name, 'playwright-millwright.config.mjs', args, extra);
  }
} else {
  const summary = [];
  for (const [name, expected, ...flags] of [
    ['ordered', 0],
    ['parallel', 0, '--workers=2'],
    ['retry', 0, '--retries=1'],
    ['exhaust', 1, '--retries=1'],
    ['serial-group', 0, '--retries=1'],
    ['fixtures', 0],
    ['fixture-failure', 1],
    ['teardown-failure', 1],
    ['context', 0],
    ['timeout', 1],
    ['worker-crash', 0, '--retries=1'],
    ['max-failures', 1, '--max-failures=1'],
  ]) {
    const exit = invoke(name, 'playwright.config.mjs', flags);
    summary.push({ name, exit, expected });
  }
  writeFileSync(join(out, 'reference-summary.json'), JSON.stringify(summary));
  const check = spawnSync(process.execPath, [join(root, 'check.mjs'), out], { encoding: 'utf8' });
  writeFileSync(join(out, 'check.log'), check.stdout + check.stderr);
  console.log(check.stdout, check.stderr);
  process.exitCode = check.status ?? 1;
}
