import { stripVTControlCharacters } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { createRequire } from 'node:module';
import type { Plan } from './plan.ts';
import {
  failureDetails,
  formatted,
  type Suite,
  type Test,
  type Step,
  type Chunk,
  type Result,
  type Diagnostic,
} from './results.ts';

export type Run = {
  plan: Plan;
  suite: Suite;
  tests: Test[];
  results: Result[];
  errors: Diagnostic[];
  startTime: Date;
  duration: number;
  status: string;
};
function chunks(data: Chunk[]) {
  return data.map((c) => (typeof c === 'string' ? { text: c } : { buffer: c.toString('base64') }));
}
function steps(items: Step[]): object[] {
  return items.flatMap((s) => {
    const children = steps(s.steps);
    if (s.category !== 'test.step') {
      return children;
    }
    return [
      { title: s.title, duration: s.duration, error: s.error, steps: children.length ? children : undefined },
    ];
  });
}
function result(r: Result) {
  const nested = steps(r.steps);
  const error = r.error
    ? { ...r.error, message: r.error.stack?.split('\n    at ')[0] ?? r.error.message }
    : undefined;
  const errors = r.errors.map((e) => ({ message: formatted(e), location: e.location }));
  return {
    attemptId: r.attemptId,
    workerIndex: r.workerIndex,
    parallelIndex: r.parallelIndex,
    status: r.status,
    duration: r.duration,
    error,
    errorLocation: error?.location,
    errors,
    stdout: chunks(r.stdout),
    stderr: chunks(r.stderr),
    retry: r.retry,
    startTime: r.startTime,
    attachments: r.attachments.map((a) => ({
      ...a,
      body: a.body
        ? Buffer.from(a.body.buffer, a.body.byteOffset, a.body.byteLength).toString('base64')
        : undefined,
    })),
    annotations: r.annotations,
    steps: nested.length ? nested : undefined,
  };
}
function testRow(t: Test) {
  return {
    timeout: t.timeout,
    annotations: t.annotations,
    expectedStatus: t.expectedStatus,
    projectId: t.projectId,
    projectName: t.projectName,
    results: t.results.map(result),
    status: t.outcome(),
  };
}
function project(nodes: Suite[]): object[] {
  return Array.from(Map.groupBy(nodes, (s) => JSON.stringify([s.title, s.location])).values(), (group) => {
    const { title, location } = group[0];
    const file = group[0].titlePath()[2];
    const suites = project(group.flatMap((s) => s.suites));
    const cases = Map.groupBy(
      group.flatMap((s) => s.tests),
      (t) => JSON.stringify([t.title, t.location]),
    );
    const specs = Array.from(cases.values(), (tests) => {
      const { title, id, tags, location } = tests[0];
      return {
        ...location,
        file,
        title,
        id,
        tags: tags.map((tag) => tag.replace(/^@/, '')),
        ok: tests.every((t) => t.ok()),
        tests: tests.map(testRow),
      };
    });
    return { ...location, title, file, specs, suites: suites.length ? suites : undefined };
  });
}
function overlap(results: Result[]) {
  let peak = results.reduce((n, r) => Math.max(n, r.peakOverlap), 0);
  const events = results.flatMap(({interval}) => interval ? [[interval[0], 1], [interval[1], -1]] : []);
  let active = 0;
  for (const [, delta] of events.sort(([a,x], [b,y]) => a - b || x - y)) {
    active += delta;
    peak = Math.max(peak, active);
  }
  return peak;
}
function json(run: Run) {
  const { startTime, duration, status, results, errors } = run;
  const stats = { startTime, duration, expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
  for (const test of run.tests) {
    stats[test.outcome()]++;
  }
  const peakOverlap = overlap(results);
  const config = {
    ...run.plan,
    groups: undefined,
    webServer: undefined,
    errors: undefined,
    version: createRequire(import.meta.url)('playwright-core/package.json').version,
  };
  const suites = project(run.suite.suites.flatMap((s) => s.suites));
  return JSON.stringify({ config, suites, errors, stats, status, peakOverlap }, null, 2);
}
function escape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;').replaceAll('>', '&gt;');
}
function cdata(text: string) {
  return `<![CDATA[${text.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}
function details(test: Test) {
  return test.results.flatMap(r => failureDetails(test, r)).join('\n');
}
function problem(test: Test) {
  const error = test.results.find(result => result.error)?.error;
  if (!error) {
    const { file, line, column } = test.location;
    return { tag: 'failure', type: 'FAILURE', message: `${basename(file)}:${line}:${column} ${test.title}` };
  }
  const text = stripVTControlCharacters(error.message);
  const prefix = text.match(/^(\w+): /);
  const message = text.slice(prefix?.[0].length ?? 0).split('\n')[0].trim();
  const matcher = text.match(/expect\([^\n]*?\)\.((?:not\.)?\w+)/);
  const tag = matcher ? 'failure' : 'error';
  const type = matcher ? 'expect.' + matcher[1] : (prefix?.[1] ?? 'Error');
  return { tag, type, message };
}
function xmlCase(test: Test, file: string) {
  const time = test.results.reduce((n, r) => n + r.duration, 0) / 1000;
  const title = test.titlePath().slice(3).join(' › ');
  const body = [];
  if (test.outcome() === 'skipped') {
    body.push('<skipped/>');
  }
  if (!test.ok()) {
    const { tag, type, message } = problem(test);
    body.push(`<${tag} message="${escape(message)}" type="${escape(type)}">${cdata(details(test))}</${tag}>`);
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    const data = test.results.flatMap((r) => r[stream]).join('');
    const tag = stream === 'stdout' ? 'system-out' : 'system-err';
    if (data) {
      body.push(`<${tag}>${cdata(data)}</${tag}>`);
    }
  }
  return `<testcase name="${escape(title)}" classname="${escape(file)}" time="${time}">${body.join('\n')}</testcase>`;
}
function counts(tests: Test[]) {
  const failed = tests.filter((t) => !t.ok());
  const errors = failed.filter((t) => problem(t).tag === 'error').length;
  return `tests="${tests.length}" failures="${failed.length - errors}" skipped="${tests.filter((t) => t.outcome() === 'skipped').length}" errors="${errors}"`;
}
function junit(run: Run) {
  const rows = [];
  for (const node of run.suite.suites.flatMap((p) => p.suites)) {
    const tests = node.allTests();
    const file = node.title;
    const time = tests.flatMap((t) => t.results).reduce((n, r) => n + r.duration, 0) / 1000;
    rows.push(
      `<testsuite name="${escape(file)}" timestamp="${run.startTime.toISOString()}" hostname="${escape(tests[0].projectName)}" ${counts(tests)} time="${time}">`,
      ...tests.map((t) => xmlCase(t, file)),
      '</testsuite>',
    );
  }
  const xml = `<testsuites ${counts(run.tests)} time="${run.duration / 1000}">\n${rows.join('\n')}\n</testsuites>`;
  return stripVTControlCharacters(xml).replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
}
export function destination(plan: Plan, name: string, options?: object) {
  const prefix = `PLAYWRIGHT_${name.toUpperCase()}_OUTPUT_`;
  const file = process.env[prefix + 'FILE'];
  if (file) {
    return resolve(file);
  }
  if (options && 'outputFile' in options && typeof options.outputFile === 'string') {
    return resolve(plan.configDir, options.outputFile);
  }
  const output = process.env[prefix + 'NAME'];
  if (output) {
    return resolve(process.env[prefix + 'DIR'] ?? plan.configDir, output);
  }
}
export async function publish(run: Run, name: string, file?: string) {
  if (name === 'null') {
    return;
  }
  const text = name === 'json' ? json(run) : junit(run);
  if (!file) {
    console.log(text);
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
