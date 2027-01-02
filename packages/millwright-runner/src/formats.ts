import { existsSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { writeReport } from './output.ts';
import { dirname, resolve, basename, relative } from 'node:path';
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
  const { error } = r;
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
function project(nodes: Suite[], root: string): object[] {
  return Array.from(Map.groupBy(nodes, (s) => JSON.stringify([s.title, s.location])).values(), (group) => {
    const { title, location } = group[0];
    const file = relative(root, location!.file);
    const suites = project(group.flatMap((s) => s.suites), root);
    const cases = Map.groupBy(
      group.flatMap((s) => s.tests),
      (t) => JSON.stringify([t.title, t.location]),
    );
    const specs = Array.from(cases.values(), (tests) => {
      const { title, id, tags, location } = tests[0];
      return {
        ...location,
        file: tests[0].source,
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
  const suites = project(run.suite.suites.flatMap((s) => s.suites), run.plan.rootDir);
  return JSON.stringify({ config, suites, errors, stats, status, peakOverlap }, null, 2);
}
const discouragedXML = /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g;
type JUnitConfig = {
  stripANSI: boolean;
  includeProject: boolean;
  includeRetries: boolean;
  configDir: string;
  outputFile?: string;
};
function envBool(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return !['0', 'false', ''].includes(raw.toLowerCase());
}
function junitConfig(plan: Plan, options?: object, outputFile?: string): JUnitConfig {
  const opt = (key: string) => Boolean(options && key in options && Reflect.get(options, key));
  return {
    stripANSI: envBool('PLAYWRIGHT_JUNIT_STRIP_ANSI', opt('stripANSIControlSequences')),
    includeProject: envBool('PLAYWRIGHT_JUNIT_INCLUDE_PROJECT_IN_TEST_NAME', opt('includeProjectInTestName')),
    includeRetries: envBool('PLAYWRIGHT_JUNIT_INCLUDE_RETRIES', opt('includeRetries')),
    configDir: plan.configDir,
    outputFile,
  };
}
function cleanXml(value: string, stripANSI: boolean) {
  const text = stripANSI ? stripVTControlCharacters(value) : value;
  return text.replace(discouragedXML, '');
}
function escapeAttr(value: string, stripANSI: boolean) {
  return cleanXml(value, stripANSI)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('>', '&gt;');
}
function cdata(text: string, stripANSI: boolean) {
  return `<![CDATA[${cleanXml(text, stripANSI).replaceAll(']]>', ']]&gt;')}]]>`;
}
function attemptDetails(test: Test, results: Result[]) {
  const parts: string[] = [];
  for (const r of results) {
    if (r.retry) parts.push(`\n    Retry #${r.retry} ${'─'.repeat(10)}\n`);
    parts.push(...failureDetails(test, r));
  }
  return stripVTControlCharacters(parts.join('\n'));
}
function problemForResult(test: Test, result: Result | undefined) {
  const error = result?.error;
  if (!error) {
    const { file, line, column } = test.location;
    return { tag: 'failure' as const, type: 'FAILURE', message: `${basename(file)}:${line}:${column} ${test.title}` };
  }
  const text = stripVTControlCharacters(error.message ?? error.value ?? '');
  const prefix = text.match(/^(\w+): /);
  const message = text.slice(prefix?.[0].length ?? 0).split('\n')[0].trim();
  const matcher = text.match(/expect\([^\n]*?\)\.((?:not\.)?\w+)/);
  const tag: 'failure' | 'error' = matcher ? 'failure' : 'error';
  const type = matcher ? 'expect.' + matcher[1] : (prefix?.[1] ?? 'Error');
  return { tag, type, message };
}
function problem(test: Test) {
  return problemForResult(test, test.results.find(r => r.error));
}
function junitProperties(test: Test, cfg: JUnitConfig) {
  if (!test.annotations.length) return [];
  const items = test.annotations.map(a => {
    const type = String(a.type ?? '');
    const desc = a.description ? String(a.description) : '';
    return `<property name="${escapeAttr(type, cfg.stripANSI)}" value="${escapeAttr(desc, cfg.stripANSI)}"></property>`;
  });
  return [`<properties>\n${items.join('\n')}\n</properties>`];
}
function collectStdio(results: Result[], cfg: JUnitConfig) {
  const out: string[] = [];
  const err: string[] = [];
  const baseDir = cfg.outputFile ? dirname(cfg.outputFile) : cfg.configDir;
  for (const r of results) {
    for (const chunk of r.stdout) out.push(String(chunk));
    for (const chunk of r.stderr) err.push(String(chunk));
    for (const att of r.attachments) {
      if (!att.path) continue;
      const rel = relative(baseDir, att.path);
      if (existsSync(att.path)) out.push(`\n[[ATTACHMENT|${rel}]]\n`);
      else err.push(`\nWarning: attachment ${rel} is missing`);
    }
  }
  const tags: string[] = [];
  if (out.length) tags.push(`<system-out>\n${cdata(out.join(''), cfg.stripANSI)}\n</system-out>`);
  if (err.length) tags.push(`<system-err>\n${cdata(err.join(''), cfg.stripANSI)}\n</system-err>`);
  return tags;
}
function retryElement(test: Test, r: Result, kind: 'flaky' | 'rerun', cfg: JUnitConfig) {
  const info = problemForResult(test, r);
  const tag = info.tag === 'error' ? `${kind}Error` : `${kind}Failure`;
  const inner = [`<stackTrace>${cdata(attemptDetails(test, [r]), cfg.stripANSI)}</stackTrace>`, ...collectStdio([r], cfg)];
  return `<${tag} message="${escapeAttr(info.message, cfg.stripANSI)}" type="${escapeAttr(info.type, cfg.stripANSI)}">\n${inner.join('\n')}\n</${tag}>`;
}
function xmlRetriesCaseBody(test: Test, body: string[], cfg: JUnitConfig) {
  if (test.ok()) {
    const passResult = test.results.at(-1)!;
    body.push(...collectStdio([passResult], cfg));
    for (const r of test.results.slice(0, -1)) {
      if (r.status !== 'passed' && r.status !== 'skipped') body.push(retryElement(test, r, 'flaky', cfg));
    }
    return { body, time: passResult.duration / 1000 };
  }
  const first = test.results[0];
  body.push(...collectStdio(first ? [first] : [], cfg));
  for (const r of test.results.slice(1)) {
    if (r.status !== 'passed' && r.status !== 'skipped') body.push(retryElement(test, r, 'rerun', cfg));
  }
  const { tag, type, message } = problemForResult(test, first);
  const text = cdata(attemptDetails(test, first ? [first] : []), cfg.stripANSI);
  body.push(`<${tag} message="${escapeAttr(message, cfg.stripANSI)}" type="${escapeAttr(type, cfg.stripANSI)}">${text}</${tag}>`);
  return { body, time: (first?.duration ?? 0) / 1000 };
}
function xmlCaseBody(test: Test, cfg: JUnitConfig) {
  const body = junitProperties(test, cfg);
  if (test.outcome() === 'skipped') {
    body.push('<skipped/>');
    return { body, time: 0 };
  }
  if (cfg.includeRetries) return xmlRetriesCaseBody(test, body, cfg);
  if (!test.ok()) {
    const { tag, type, message } = problem(test);
    body.push(`<${tag} message="${escapeAttr(message, cfg.stripANSI)}" type="${escapeAttr(type, cfg.stripANSI)}">${cdata(attemptDetails(test, test.results), cfg.stripANSI)}</${tag}>`);
  }
  body.push(...collectStdio(test.results, cfg));
  return { body, time: test.results.reduce((n, r) => n + r.duration, 0) / 1000 };
}
function xmlCase(test: Test, file: string, cfg: JUnitConfig) {
  const prefix = cfg.includeProject && test.projectName ? `[${test.projectName}] ` : '';
  const title = prefix + test.titlePath().slice(3).join(' › ');
  const { body, time } = xmlCaseBody(test, cfg);
  return `<testcase name="${escapeAttr(title, cfg.stripANSI)}" classname="${escapeAttr(file, cfg.stripANSI)}" time="${time}">${body.join('\n')}</testcase>`;
}
function counts(tests: Test[]) {
  const failed = tests.filter((t) => !t.ok());
  const errors = failed.filter((t) => problem(t).tag === 'error').length;
  return `tests="${tests.length}" failures="${failed.length - errors}" skipped="${tests.filter((t) => t.outcome() === 'skipped').length}" errors="${errors}"`;
}
function junit(run: Run, options?: object, outputFile?: string) {
  const cfg = junitConfig(run.plan, options, outputFile);
  const rows = [];
  for (const node of run.suite.suites.flatMap((p) => p.suites)) {
    const tests = node.allTests();
    const file = node.title;
    const time = tests.flatMap((t) => t.results).reduce((n, r) => n + r.duration, 0) / 1000;
    rows.push(
      `<testsuite name="${escapeAttr(file, cfg.stripANSI)}" timestamp="${run.startTime.toISOString()}" hostname="${escapeAttr(tests[0].projectName, cfg.stripANSI)}" ${counts(tests)} time="${time}">`,
      ...tests.map((t) => xmlCase(t, file, cfg)),
      '</testsuite>',
    );
  }
  const id = escapeAttr(process.env.PLAYWRIGHT_JUNIT_SUITE_ID || '', cfg.stripANSI);
  const suiteName = escapeAttr(process.env.PLAYWRIGHT_JUNIT_SUITE_NAME || '', cfg.stripANSI);
  return `<testsuites id="${id}" name="${suiteName}" ${counts(run.tests)} time="${run.duration / 1000}">\n${rows.join('\n')}\n</testsuites>`;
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
export async function publish(run: Run, name: string, file?: string, options?: object) {
  if (name === 'null') {
    return;
  }
  const text = name === 'json' ? json(run) : junit(run, options, file);
  if (!file) {
    console.log(text);
    return;
  }
  await writeReport(file, text, run.plan.projects.map(p => p.outputDir));
}
