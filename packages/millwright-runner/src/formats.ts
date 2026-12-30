import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import type { Plan } from './plan.ts';
import {
  label,
  formatted,
  type Test,
  type Step,
  type Chunk,
  type Result,
  type Diagnostic,
} from './results.ts';

export type Run = {
  plan: Plan;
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
      body: a.body ? Buffer.from(a.body).toString('base64') : undefined,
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
    projectId: t.projectName,
    projectName: t.projectName,
    results: t.results.map(result),
    status: t.outcome(),
  };
}
type Spec = {
  title: string;
  ok: boolean;
  tags: string[];
  id: string;
  file: string;
  line: number;
  column: number;
  tests: ReturnType<typeof testRow>[];
};
type Group = { title: string; file: string; line: number; column: number; specs: Spec[]; suites?: Group[] };
function child(groups: Group[], title: string, file: string, line: number, column: number) {
  let group = groups.find((s) => s.file === file && s.title === title && s.line === line);
  if (!group) {
    group = { title, file, line, column, specs: [] };
    groups.push(group);
  }
  return group;
}
function suites(run: Run) {
  const roots: Group[] = [];
  for (const t of run.tests) {
    const { line, column } = t.location;
    const file = relative(run.plan.rootDir, t.location.file);
    let group = child(roots, file, file, 0, 0);
    const parents = [];
    for (let p = t.parent; p.type === 'describe' && p.parent; p = p.parent) {
      parents.unshift(p);
    }
    for (const p of parents) {
      group = child((group.suites ??= []), p.title, file, p.location?.line ?? 0, p.location?.column ?? 0);
    }
    let spec = group.specs.find((s) => s.title === t.title && s.line === line);
    if (!spec) {
      spec = {
        title: t.title,
        ok: true,
        tags: t.tags.map((tag) => tag.replace(/^@/, '')),
        id: t.id,
        file,
        line,
        column,
        tests: [],
      };
      group.specs.push(spec);
    }
    spec.ok &&= t.ok();
    spec.tests.push(testRow(t));
  }
  return roots;
}
function json(run: Run) {
  const { startTime, duration, status, results, errors } = run;
  const stats = { startTime, duration, expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
  for (const test of run.tests) {
    stats[test.outcome()]++;
  }
  const peakOverlap = results.reduce((n, r) => Math.max(n, r.peakOverlap), 0);
  const config = { ...run.plan, groups: undefined, error: undefined, version: '1.62.1' };
  const flat = results.map((r) => ({
    ...r,
    errors: r.errors.map(({ message }) => ({ message })),
    steps: steps(r.steps),
  }));
  return JSON.stringify(
    { config, suites: suites(run), errors, stats, status, peakOverlap, results: flat },
    null,
    2,
  );
}
function escape(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
    .replaceAll('>', '&gt;');
}
function cdata(text: string) {
  return `<![CDATA[${text.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}
function details(test: Test) {
  return test.results.flatMap((r) => r.errors.map(formatted)).join('\n');
}
function problem(test: Test) {
  const error = test.results.at(-1)?.error;
  const message = error?.message ?? label(test);
  const matcher = message.match(/expect\([^\n]*?\)\.(?:not\.)?(\w+)/);
  const tag = matcher ? 'failure' : 'error';
  const type = matcher ? 'expect.' + matcher[1] : (error?.stack?.split(':')[0] ?? 'Error');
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
  for (const tests of Map.groupBy(run.tests, (t) =>
    JSON.stringify([t.projectName, t.location.file]),
  ).values()) {
    const file = relative(run.plan.rootDir, tests[0].location.file);
    const time = tests.flatMap((t) => t.results).reduce((n, r) => n + r.duration, 0) / 1000;
    rows.push(
      `<testsuite name="${escape(file)}" timestamp="${run.startTime.toISOString()}" hostname="${escape(tests[0].projectName)}" ${counts(tests)} time="${time}">`,
      ...tests.map((t) => xmlCase(t, file)),
      '</testsuite>',
    );
  }
  return `<testsuites ${counts(run.tests)} time="${run.duration / 1000}">\n${rows.join('\n')}\n</testsuites>`;
}
export function destination(plan: Plan, name: string, options?: object) {
  if (name === 'html') {
    const folder =
      options && 'outputFolder' in options && typeof options.outputFolder === 'string'
        ? options.outputFolder
        : 'playwright-report';
    return resolve(plan.configDir, folder, 'index.html');
  }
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
  let text;
  if (name === 'json') {
    text = json(run);
  } else if (name === 'junit') {
    text = junit(run);
  } else if (name === 'html') {
    text = `<!doctype html><meta charset="utf-8"><title>Millwright results</title><ol>${run.tests.map((t) => `<li>${escape(label(t))}: ${t.outcome()}<pre>${escape(details(t))}</pre></li>`).join('')}</ol>`;
  } else {
    return;
  }
  if (!file) {
    console.log(text);
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
