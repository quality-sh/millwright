import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
registerHooks({
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) return next(url, context);
    const text = readFileSync(new URL(url), 'utf8');
    const source = text.replace(
      /^(\s*import)\s+\{([^}]*)\}(?=\s+from\s+['"](?:@playwright\/test|playwright\/test)\/reporter['"])/gm,
      (_, head: string, names: string) => head + ' type {' + names.replace(/\btype\s+/g, '') + '}',
    );
    return source === text ? next(url, context) : { format: 'module-typescript', source, shortCircuit: true };
  },
});
import type { Attachment, Identity } from './dsl.ts';
import type { Case, Plan } from './plan.ts';
import type { Outcome } from './host.ts';
import {
  catalog,
  label,
  diagnostic,
  onErrorDiagnostic,
  failureDetails,
  formatted,
  type Test,
  type Suite,
  type Result,
  type Chunk,
  type Step,
  type Diagnostic,
  type Event,
} from './results.ts';
import { destination, publish, type Run } from './formats.ts';
import { recordArtifacts, writeReport } from './output.ts';
import { ansi, failureHeader, formatAttachments, formatDuration, githubReporter, slowTestFiles } from './reporters.ts';
import { listReporter, type ListReporterOptions } from './list-reporter.ts';

export type WorkerErrorInfo = { workerIndex: number; parallelIndex: number; projectId: string };
type ReporterWorkerInfo = { workerIndex: number; parallelIndex: number; project: Plan['projects'][number]; config: Plan };
type Output = (chunk: Chunk, test?: Test, result?: Result) => void;
interface Reporter {
  printsToStdio?: () => boolean;
  onBegin?: (config: Plan, suite: Suite) => void;
  onTestBegin?: (test: Test, result: Result) => void;
  onTestEnd?: (test: Test, result: Result) => void;
  onStdOut?: Output;
  onStdErr?: Output;
  onStepBegin?: (test: Test, result: Result, step: Step) => void;
  onStepEnd?: (test: Test, result: Result, step: Step) => void;
  onError?: (error: Diagnostic, workerInfo?: ReporterWorkerInfo) => void;
  onEnd?: (
    result: Pick<Run, 'status' | 'duration' | 'startTime'>,
  ) => Promise<void | { status: string }> | void | { status: string };
  onExit?: () => Promise<void> | void;
}
function duration(ms: number) {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}
function verdict(t: Test): string {
  const last = t.results.at(-1);
  if (!last) {
    return 'did not run';
  }
  if (last.status === 'interrupted') {
    return last.status;
  }
  if (t.outcome() === 'skipped' && t.expectedStatus !== 'skipped') {
    return 'did not run';
  }
  return { expected: 'passed', unexpected: 'failed', skipped: 'skipped', flaky: 'flaky' }[t.outcome()];
}
function printAttachments(result: Result) {
  for (const line of formatAttachments(result)) console.log(line);
}
function failures(groups: Map<string, Test[]>, skipped?: ReadonlySet<Test>, startIndex = 0) {
  let index = startIndex;
  for (const kind of ['failed', 'interrupted', 'flaky']) {
    for (const t of groups.get(kind) ?? []) {
      if (skipped?.has(t)) continue;
      console.log(`\n${failureHeader(t, ++index, t.results.at(-1))}\n`);
      for (const r of t.results) {
        if (r.retry) {
          console.log(`    Retry #${r.retry} ${'─'.repeat(10)}\n`);
        }
        for (const message of failureDetails(t, r)) {
          console.log(message.replace(/^(?=.)/gm, '    ') + '\n');
        }
        printAttachments(r);
      }
    }
  }
}
function printSlowTests(run: Run) {
  const slow = slowTestFiles(run);
  for (const item of slow) {
    const project = item.project ? `[${item.project}] › ` : '';
    console.log(`  Slow test file: ${project}${item.file} (${formatDuration(item.duration)})`);
  }
  if (slow.length) {
    console.log('  Consider running tests from slow files in parallel. See https://playwright.dev/docs/test-parallel');
  }
}
function summary(run: Run, skippedFailures?: ReadonlySet<Test>, inlineFailures = 0) {
  const groups = Map.groupBy(run.tests, verdict);
  failures(groups, skippedFailures, inlineFailures);
  if (run.status === 'timedout' && run.plan.globalTimeout) {
    console.log(`  Timed out waiting ${run.plan.globalTimeout / 1000}s for the test suite to run`);
  }
  printSlowTests(run);
  for (const kind of ['failed', 'interrupted', 'flaky', 'skipped', 'did not run', 'passed']) {
    const tests = groups.get(kind);
    if (!tests) {
      continue;
    }
    console.log(`  ${tests.length} ${kind}${kind === 'passed' ? ` (${duration(run.duration)})` : ''}`);
    if (['failed', 'flaky', 'interrupted'].includes(kind)) {
      for (const t of tests) {
        console.log(`    ${label(t)}`);
      }
    }
  }
  const count = run.errors.length;
  if (count && ['passed', 'failed', 'interrupted', 'flaky'].some(kind => groups.has(kind))) {
    const subject = count === 1 ? '1 error was' : `${count} errors were`;
    console.log(`  ${subject} not a part of any test, see above for details`);
  }
}
function mark(r: Result) {
  if (r.status === 'skipped') {
    return '-';
  }
  if (r.status === r.expectedStatus) {
    return '·';
  }
  return r.status === 'timedOut' ? 'T' : 'F';
}
function dotSymbol(t: Test, r: Result) {
  if (r.status === 'skipped') return ansi.yellow('°');
  if (r.status !== r.expectedStatus && r.retry < t.retries) return ansi.gray('×');
  if (t.outcome() === 'flaky') return ansi.yellow('±');
  const ch = mark(r);
  return ch === '·' ? ansi.green(ch) : ansi.red(ch);
}
function list(tests: Test[]) {
  console.log('Listing tests:');
  for (const test of tests) console.log(`  ${label(test)}`);
  const files = new Set(tests.map((t) => t.location.file)).size;
  console.log(`Total: ${tests.length} test${tests.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`);
}
function writeStreamChunk(stream: 'stdout' | 'stderr', chunk: Chunk, stripAnsi: boolean, lineMode: boolean) {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  const out = stripAnsi ? stripVTControlCharacters(text) : chunk;
  process[stream].write(out);
  if (lineMode && !text.endsWith('\n')) process[stream].write('\n\n');
}
function lineTitle(t: Test, step?: Step) {
  if (!step) return label(t);
  const parts: string[] = [];
  for (let cur: Step | undefined = step; cur; cur = cur.parent) {
    if (cur.category === 'test.step') parts.unshift(cur.title.split('\n')[0]);
  }
  return parts.length ? `${label(t)} › ${parts.join(' › ')}` : label(t);
}
function terminal(name: string, run: Run): Reporter {
  const stripAnsi = process.env.FORCE_COLOR === '0' || process.env.NO_COLOR !== undefined;
  let lastOutputTest: Test | undefined;
  const write = (stream: 'stdout' | 'stderr') => (chunk: Chunk, test?: Test) => {
    if (run.plan.quiet) return;
    if (name === 'line' && test && lastOutputTest !== test) {
      process[stream].write(`${label(test)}\n`);
      lastOutputTest = test;
    }
    writeStreamChunk(stream, chunk, stripAnsi, name === 'line');
  };
  if (run.plan.list && !run.plan.errors)
    return {
      onStdOut: write('stdout'),
      onStdErr: write('stderr'),
      onError: e => console.error(formatted(e, run.plan.rootDir)),
      onEnd: () => list(run.tests),
    };
  const total = run.tests.length;
  const workers = run.plan.metadata.actualWorkers;
  let index = 0;
  let dotCount = 0;
  const numbers = new WeakMap<Result, number>();
  const writeLineStatus = (t: Test, r: Result, step?: Step) => {
    const retryPrefix = r.retry ? ' (retries)' : '';
    const retrySuffix = r.retry ? ` (retry #${r.retry})` : '';
    process.stdout.write(`[${index}/${total}]${retryPrefix} ${lineTitle(t, step)}${retrySuffix}\n`);
  };
  return {
    onBegin() {
      if (total) {
        console.log(
          `\nRunning ${total} test${total === 1 ? '' : 's'} using ${workers} worker${workers === 1 ? '' : 's'}${name === 'dot' ? '' : '\n'}`,
        );
      }
    },
    onTestBegin(t, r) {
      numbers.set(r, ++index);
      if (name === 'line') writeLineStatus(t, r);
    },
    onStepBegin(t, r, step) {
      if (name === 'line' && step.category === 'test.step') writeLineStatus(t, r, step);
    },
    onTestEnd(t, r) {
      if (name === 'dot') {
        if (dotCount === 80) {
          process.stdout.write('\n');
          dotCount = 0;
        }
        dotCount++;
        process.stdout.write(dotSymbol(t, r));
      }
      if (name === 'list') {
        const symbol = mark(r) === '·' ? '✓' : mark(r).replace(/[FT]/, '✘');
        console.log(`  ${symbol}  ${numbers.get(r)} ${label(t)} (${duration(r.duration)})`);
      }
    },
    onStdOut: write('stdout'),
    onStdErr: write('stderr'),
    onError(e) {
      console.error(formatted(e, run.plan.rootDir));
      dotCount = 0;
    },
    onEnd() {
      console.log();
      summary(run);
    },
  };
}
const reporterFailed = new WeakSet<Reporter>();
function protectedReporter(reporter: Reporter): Reporter {
  const failed = (e: unknown) => {
    reporterFailed.add(proxy);
    console.error('Error in reporter:', e);
  };
  const proxy: Reporter = new Proxy(reporter, {
    get(target, key) {
      if (key === 'onEnd' || key === 'onExit') {
        const callback = target[key];
        return callback?.bind(target);
      }
      if (typeof key !== 'string' || (!key.startsWith('on') && key !== 'printsToStdio')) {
        return Reflect.get(target, key);
      }
      return (...args: unknown[]) => {
        try {
          const fn: unknown = Reflect.get(target, key);
          if (typeof fn === 'function') {
            const value: unknown = Reflect.apply(fn, target, args);
            return value instanceof Promise ? value.catch(failed) : value;
          }
        } catch (e) {
          failed(e);
        }
      };
    },
  });
  return proxy;
}
export function loadReporters(entries: Plan['reporter']) {
  return Promise.all(entries.map(async ([name, options]) => {
    if (!name.startsWith('/')) return;
    const module = await import(pathToFileURL(name).href);
    return protectedReporter(new (module.default?.default ?? module.default)(options ?? {}));
  }));
}
function parseListOptions(options?: object): ListReporterOptions | undefined {
  if (!options) return undefined;
  const printSteps = 'printSteps' in options && typeof options.printSteps === 'boolean' ? options.printSteps : undefined;
  const printFailuresInline =
    'printFailuresInline' in options && typeof options.printFailuresInline === 'boolean' ? options.printFailuresInline : undefined;
  return { printSteps, printFailuresInline };
}
function builtin(run: Run, name: string, options?: object): Reporter {
  if (name === 'list' && (!run.plan.list || run.plan.errors)) {
    return listReporter(run, summary, parseListOptions(options));
  }
  if (['dot', 'list', 'line'].includes(name)) {
    return terminal(name, run);
  }
  if (name === 'github') {
    const withDot = run.plan.reporter.some(([n]) => n === 'dot');
    return githubReporter(run, withDot);
  }
  const file = destination(run.plan, name, options);
  return { printsToStdio: () => name !== 'null' && !file, onEnd: () => publish(run, name, file, options) };
}
type Current = { test: Test; result: Result; steps: Map<number, Step>; bytes: number };
function output(reporters: Reporter[], event: Extract<Event, { kind: 'output' }>, current?: Current) {
  const chunk = typeof event.chunk === 'string' ? event.chunk : Buffer.from(event.chunk);
  if (current && (current.bytes += Buffer.byteLength(chunk)) <= 1024 * 1024) {
    current.result[event.stream].push(chunk);
  }
  const method = event.stream === 'stdout' ? 'onStdOut' : 'onStdErr';
  for (const r of reporters) {
    r[method]?.(chunk, current?.test, current?.result);
  }
}
function handleStepEvent(
  reporters: Reporter[],
  current: Current,
  event: Extract<Event, { kind: 'begin' | 'end' }>,
) {
  const { test, result, steps } = current;
  if (event.kind === 'begin') {
    const parent = steps.get(event.parent ?? -1);
    const step: Step = {
      title: event.title,
      category: event.category,
      location: event.location,
      attachments: [],
      startTime: new Date(event.time),
      duration: -1,
      steps: [],
      parent,
      titlePath: () => [...(parent?.titlePath() ?? []), event.title],
    };
    steps.set(event.id, step);
    (parent ?? result).steps.push(step);
    reporters.forEach((r) => r.onStepBegin?.(test, result, step));
    return;
  }
  const step = steps.get(event.id);
  if (!step) return;
  step.error = event.error && diagnostic(event.error);
  step.annotations = event.annotations;
  step.attachments = (event.attachmentIndices ?? [])
    .map(i => result.attachments[i])
    .filter((a): a is Attachment => a !== undefined);
  step.duration = event.time - step.startTime.getTime();
  steps.delete(event.id);
  reporters.forEach((r) => r.onStepEnd?.(test, result, step));
}
function normalizeAttachment(item: Attachment): Attachment {
  if (!item.body || Buffer.isBuffer(item.body)) return item;
  return { ...item, body: Buffer.from(item.body.buffer, item.body.byteOffset, item.body.byteLength) };
}
function events(reporters: Reporter[], slots: Map<number, Current>) {
  return (event: Event) => {
    const current = slots.get(event.attemptId ?? -1);
    if (event.attemptId !== undefined && !current) {
      return;
    }
    if (event.kind === 'output') {
      output(reporters, event, current);
      return;
    }
    if (!current) {
      return;
    }
    if (event.kind === 'attachment') {
      current.result.attachments[event.index] = normalizeAttachment(event.attachment);
      return;
    }
    handleStepEvent(reporters, current, event);
  };
}
type RunArtifacts = { historyFile: string; attempts: Set<string>; outputs: Set<string>; configured: string[] };
async function saveHistory(run: Run, artifacts?: RunArtifacts) {
  if (!artifacts) return;
  const failedTests = run.tests.filter(test => !test.ok()).map(test => test.id);
  const text = JSON.stringify({ status: run.status, failedTests });
  await writeReport(artifacts.historyFile, text, [...artifacts.outputs], artifacts.configured);
}
async function finishReporters(run: Run, reporters: Reporter[], artifacts?: RunArtifacts) {
  let failed = reporters.some(r => reporterFailed.has(r));
  async function invoke<T>(callback: () => T) {
    try {
      return await callback();
    } catch (error) {
      failed = true;
      const diagnostic = { message: String(error), stack: error instanceof Error ? error.stack : undefined };
      run.errors.push(diagnostic);
      for (const reporter of reporters) reporter.onError?.(diagnostic);
    }
  }
  for (const reporter of reporters) {
    const { status, startTime, duration } = run;
    const override = await invoke(() => reporter.onEnd?.({ status, startTime, duration }));
    if (override?.status) run.status = override.status;
  }
  await invoke(() => saveHistory(run, artifacts));
  for (const reporter of reporters) await invoke(() => reporter.onExit?.());
  if (artifacts) await recordArtifacts(run.plan.configDir, artifacts.attempts, new Set(artifacts.configured));
  return run.status === 'passed' && !failed ? 0 : 1;
}
export function report(plan: Plan, loaded: (Reporter | undefined)[], started: number, artifacts?: RunArtifacts) {
  const { suite, tests } = catalog(plan);
  if (plan.list) for (const test of tests.values()) test.block();
  const run: Run = {
    plan,
    suite,
    tests: suite.allTests(),
    results: [],
    errors: [],
    startTime: new Date(performance.timeOrigin + started),
    duration: 0,
    status: 'passed',
  };
  const capture = plan.reporter.some(([name]) => !['dot', 'list', 'line', 'null', 'github'].includes(name));
  const reporters = plan.reporter.map(([name, options], i) => loaded[i] ?? builtin(run, name, options));
  const hasStdio = reporters.some((r) => r.printsToStdio?.() ?? true);
  const customSteps = reporters.some(
    (r, i) =>
      plan.reporter[i][0].startsWith('/') &&
      ('onStepBegin' in r || 'onStepEnd' in r || 'onTestEnd' in r || ('onBegin' in r && 'onEnd' in r)),
  );
  if (!hasStdio) {
    reporters.unshift(terminal(process.env.CI ? 'dot' : 'line', run));
  }
  const reportSteps =
    customSteps ||
    plan.reporter.some(([name]) => name === 'line' || name === 'list') ||
    (!hasStdio && !process.env.CI);
  if (!plan.quiet && plan.reporter.every(([name]) => name.startsWith('/')) && !reporters.some(r => 'onStdOut' in r))
    reporters.push({ onStdOut: (chunk, test) => { if (!test) process.stdout.write(chunk); } });
  const slots = new Map<number, Current>();
  function end(id: Identity, outcome: Outcome) {
    const current = slots.get(id.attemptId);
    if (!current) {
      return;
    }
    const { test, result, steps } = current;
    const errors = outcome.errors.map(({ prefix = '', ...error }) => {
      const message = error.message !== undefined ? prefix + error.message : undefined;
      return diagnostic({ ...error, message, stack: error.stack || message });
    });
    for (const step of [...steps.values()].reverse()) {
      if (outcome.status === 'timedOut') step.error = errors[0];
      step.duration = Date.now() - step.startTime.getTime();
      reporters.forEach((r) => r.onStepEnd?.(test, result, step));
    }
    steps.clear();

    const attachments = result.attachments;
    for (let i = attachments.length; i < outcome.attachments.length; i++) {
      attachments.push(normalizeAttachment(outcome.attachments[i]));
    }
    Object.assign(result, outcome, { errors, error: errors[0], attachments });
    if (id.workerIndex === -1) {
      result.expectedStatus = test.expectedStatus;
    } else {
      test.expectedStatus = result.expectedStatus;
      test.annotations = result.annotations;
    }
    run.results.push(result);
    slots.delete(id.attemptId);
    reporters.forEach((r) => r.onTestEnd?.(test, result));
  }
  let finished: Promise<number> | undefined;
  return {
    suite,
    tests,
    start() {
      const config = { ...plan, projects: [...plan.projects] };
      reporters.forEach((r) => r.onBegin?.(config, suite));
    },
    reportTitles: plan.reporter.some(([name]) => name === 'json'),
    reportSteps,
    event: events(reporters, slots),
    error(raw: Diagnostic, workerRef?: WorkerErrorInfo) {
      const error = onErrorDiagnostic(raw, plan.rootDir);
      run.errors.push(error);
      const project = workerRef ? plan.projects.find(p => p.id === workerRef.projectId) : undefined;
      const workerInfo =
        workerRef && project
          ? { workerIndex: workerRef.workerIndex, parallelIndex: workerRef.parallelIndex, project, config: plan }
          : undefined;
      reporters.forEach((r) => r.onError?.(error, workerInfo));
    },
    begin(id: Identity, item: Case) {
      const test = tests.get(item);
      if (!test) {
        throw Error('Unregistered test');
      }
      const result: Result = {
        ...id,
        startTime: new Date(),
        duration: 0,
        expectedStatus: test.expectedStatus,
        status: 'skipped',
        steps: [],
        errors: [],
        attachments: [],
        stderr: [],
        stdout: [],
        peakOverlap: 0,
      };
      slots.set(id.attemptId, { result, test, steps: new Map(), bytes: capture ? 0 : Infinity });
      test.results.push(result);
      reporters.forEach((r) => r.onTestBegin?.(test, result));
    },
    end,
    finish(failures: number, status?: 'timedout' | 'interrupted') {
      return (finished ??= finish(failures, status));
    },
  };
  function closeAttempts(stopped: boolean) {
    if (stopped) for (const test of run.tests) if (!test.results.length) test.block();
    for (const { result } of slots.values()) {
      end(result, { ...result, status: 'interrupted', duration: Date.now() - result.startTime.getTime() });
    }
  }
  async function finish(failures: number, status?: 'timedout' | 'interrupted') {
    closeAttempts(status !== undefined);
    run.duration = performance.now() - started;
    run.status = status ?? (failures ? 'failed' : 'passed');
    return finishReporters(run, reporters, artifacts);
  }
}
