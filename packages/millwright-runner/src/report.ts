import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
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
import { defaultTerminal } from './defaults.ts';
import type { Identity } from './dsl.ts';
import type { Case, Plan } from './plan.ts';
import type { Outcome } from './host.ts';
import {
  catalog,
  label,
  diagnostic,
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
  onError?: (error: Diagnostic) => void;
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
function snapshotAttachmentLabel(name: string) {
  if (/-expected(?:\.[^./\\]+)?$/.test(name)) return 'Expected';
  if (/-actual(?:\.[^./\\]+)?$/.test(name)) return 'Received';
  if (/-previous(?:\.[^./\\]+)?$/.test(name)) return 'Previous';
  if (/-diff(?:\.[^./\\]+)?$/.test(name)) return 'Diff';
  return undefined;
}
function printAttachments(result: Result) {
  for (const attachment of result.attachments) {
    if (!attachment.path) continue;
    const tag = snapshotAttachmentLabel(attachment.name);
    if (!tag) continue;
    console.log(`    ${tag}: ${relative(process.cwd(), attachment.path)}`);
  }
}
function failures(groups: Map<string, Test[]>) {
  let index = 0;
  for (const kind of ['failed', 'interrupted', 'flaky']) {
    for (const t of groups.get(kind) ?? []) {
      console.log(`\n  ${++index}) ${label(t)} ${'─'.repeat(10)}\n`);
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
function summary(run: Run) {
  const groups = Map.groupBy(run.tests, verdict);
  failures(groups);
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
function dot(t: Test, r: Result) {
  if (r.status === 'skipped') {
    return '°';
  }
  if (r.status !== r.expectedStatus && r.retry < t.retries) {
    return '×';
  }
  return t.outcome() === 'flaky' ? '±' : mark(r);
}
function list(tests: Test[]) {
  console.log('Listing tests:');
  for (const test of tests) console.log(`  ${label(test)}`);
  const files = new Set(tests.map((t) => t.location.file)).size;
  console.log(`Total: ${tests.length} test${tests.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`);
}
function terminal(name: string, run: Run): Reporter {
  const write = (stream: 'stdout' | 'stderr') => (chunk: Chunk) => {
    if (!run.plan.quiet) {
      process[stream].write(chunk);
    }
  };
  if (run.plan.list && !run.plan.errors)
    return {
      onStdOut: write('stdout'),
      onStdErr: write('stderr'),
      onError: e => console.error(formatted(e, run.plan.rootDir)),
      onEnd: () => list(run.tests),
    };
  let total = run.tests.length;
  const workers = run.plan.metadata.actualWorkers;
  let index = 0;
  const numbers = new WeakMap<Result, number>();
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
      if (name === 'line') {
        if (r.retry) {
          total++;
        }
        process.stdout.write(`[${index}/${total}] ${label(t)}${r.retry ? ` (retry #${r.retry})` : ''}\n`);
      }
    },
    onTestEnd(t, r) {
      if (name === 'dot') {
        process.stdout.write(dot(t, r));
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
    },
    onEnd() {
      console.log();
      summary(run);
    },
  };
}
function protectedReporter(reporter: Reporter): Reporter {
  const failed = (e: unknown) => console.error('Error in reporter:', e);
  return new Proxy(reporter, {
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
}
export function loadReporters(entries: Plan['reporter']) {
  return Promise.all(entries.map(async ([name, options]) => {
    if (!name.startsWith('/')) return;
    const module = await import(pathToFileURL(name).href);
    return protectedReporter(new (module.default?.default ?? module.default)(options ?? {}));
  }));
}
function builtin(run: Run, name: string, options?: object): Reporter {
  if (['dot', 'list', 'line'].includes(name)) {
    return terminal(name, run);
  }
  const file = destination(run.plan, name, options);
  return { printsToStdio: () => name !== 'null' && !file, onEnd: () => publish(run, name, file) };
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
    } else {
      const step = steps.get(event.id);
      if (step) {
        step.error = event.error && diagnostic(event.error);
        step.annotations = event.annotations;
        step.attachments = event.attachments ?? [];
        step.duration = event.time - step.startTime.getTime();
        steps.delete(event.id);
        reporters.forEach((r) => r.onStepEnd?.(test, result, step));
      }
    }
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
  let failed = false;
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
  const capture = plan.reporter.some(([name]) => !['dot', 'list', 'line', 'null'].includes(name));
  const reporters = plan.reporter.map(([name, options], i) => loaded[i] ?? builtin(run, name, options));
  const reportSteps = reporters.some((r, i) => plan.reporter[i][0].startsWith('/') &&
    ('onStepBegin' in r || 'onStepEnd' in r || 'onTestEnd' in r || ('onBegin' in r && 'onEnd' in r)));
  if (!reporters.some((r) => r.printsToStdio?.() ?? true)) reporters.unshift(terminal(defaultTerminal, run));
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
      const message = prefix + error.message;
      return diagnostic({ ...error, message, stack: error.stack || message });
    });
    for (const step of [...steps.values()].reverse()) {
      if (outcome.status === 'timedOut') step.error = errors[0];
      step.duration = Date.now() - step.startTime.getTime();
      reporters.forEach((r) => r.onStepEnd?.(test, result, step));
    }
    steps.clear();

    Object.assign(result, outcome, { errors, error: errors[0] });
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
    error(raw: Diagnostic) {
      const error = diagnostic(raw);
      run.errors.push(error);
      reporters.forEach((r) => r.onError?.(error));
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
