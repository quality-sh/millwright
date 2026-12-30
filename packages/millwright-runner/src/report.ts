import type { Identity } from './dsl.ts';
import type { Case, Plan } from './plan.ts';
import type { Outcome } from './host.ts';
import {
  catalog,
  label,
  diagnostic,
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
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}
function verdict(t: Test): string {
  const last = t.results.at(-1);
  if (last?.status === 'interrupted') {
    return 'interrupted';
  }
  if (t.outcome() === 'skipped') {
    return t.expectedStatus === 'skipped' ? 'skipped' : 'did not run';
  }
  if (t.outcome() === 'flaky') {
    return 'flaky';
  }
  return t.ok() ? 'passed' : 'failed';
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
        for (const error of r.errors) {
          console.log(`    ${formatted(error)}\n`);
        }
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
function terminal(name: string, run: Run): Reporter {
  const total = run.tests.length;
  const workers = Math.min(run.plan.workers, run.plan.groups.length);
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
        process.stdout.write(`[${index}/${total}] ${label(t)}\n`);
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
    onStdOut(chunk) {
      if (!run.plan.quiet) {
        process.stdout.write(chunk);
      }
    },
    onStdErr(chunk) {
      if (!run.plan.quiet) {
        process.stderr.write(chunk);
      }
    },
    onError(e) {
      console.error(formatted(e));
    },
    onEnd() {
      console.log();
      summary(run);
    },
  };
}
async function create(run: Run, name: string, options?: object): Promise<Reporter> {
  if (['dot', 'list', 'line'].includes(name)) {
    return terminal(name, run);
  }
  if (name.startsWith('/')) {
    const module = await import(name);
    return new (module.default?.default ?? module.default)(options);
  }
  const file = destination(run.plan, name, options);
  return { printsToStdio: () => !file, onEnd: () => publish(run, name, file) };
}
type Current = { test: Test; result: Result };
function output(reporters: Reporter[], event: Extract<Event, { kind: 'output' }>, current?: Current) {
  const chunk = typeof event.chunk === 'string' ? event.chunk : Buffer.from(event.chunk);
  current?.result[event.stream].push(chunk);
  const method = event.stream === 'stdout' ? 'onStdOut' : 'onStdErr';
  for (const r of reporters) {
    r[method]?.(chunk, current?.test, current?.result);
  }
}
function events(reporters: Reporter[], slots: Map<number, Current>) {
  const steps = new Map<number, Step>();
  return (event: Event) => {
    const current = slots.get(event.slot ?? -1);
    if (event.kind === 'output') {
      output(reporters, event, current);
      return;
    }
    if (!current) {
      return;
    }
    const { test, result } = current;
    if (event.kind === 'begin') {
      const parent = steps.get(event.parent ?? -1);
      const step: Step = {
        title: event.title,
        category: event.category,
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
        step.error = event.error;
        step.duration = event.time - step.startTime.getTime();
        steps.delete(event.id);
        reporters.forEach((r) => r.onStepEnd?.(test, result, step));
      }
    }
  };
}
export async function report(plan: Plan) {
  const { suite, tests } = catalog(plan);
  const run: Run = {
    plan,
    tests: suite.allTests(),
    results: [],
    errors: [],
    startTime: new Date(),
    duration: 0,
    status: 'passed',
  };
  const reporters = await Promise.all(plan.reporter.map(([name, options]) => create(run, name, options)));
  if (!reporters.some((r) => r.printsToStdio?.() ?? true)) {
    reporters.unshift(terminal(process.env.CI ? 'dot' : 'line', run));
  }
  reporters.forEach((r) => r.onBegin?.(plan, suite));
  const slots = new Map<number, Current>();
  function end(id: Identity, outcome: Outcome) {
    const current = slots.get(id.parallelIndex);
    if (!current) {
      return;
    }
    const { test, result } = current;
    const errors = outcome.errors.map(diagnostic);
    Object.assign(result, outcome, { errors, error: errors[0] });
    test.expectedStatus = result.expectedStatus;
    test.annotations = result.annotations;
    run.results.push(result);
    slots.delete(id.parallelIndex);
    reporters.forEach((r) => r.onTestEnd?.(test, result));
  }
  return {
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
      slots.set(id.parallelIndex, { result, test });
      test.results.push(result);
      reporters.forEach((r) => r.onTestBegin?.(test, result));
    },
    end,
    async finish(failures: number, interrupted = false) {
      for (const { result } of slots.values()) {
        end(result, { ...result, status: 'interrupted', duration: Date.now() - result.startTime.getTime() });
      }
      run.duration = Date.now() - run.startTime.getTime();
      run.status = failures ? 'failed' : 'passed';
      if (interrupted) {
        run.status = 'interrupted';
      }
      for (const r of reporters) {
        const override = await r.onEnd?.({
          status: run.status,
          startTime: run.startTime,
          duration: run.duration,
        });
        if (override?.status) {
          run.status = override.status;
        }
      }
      for (const r of reporters) {
        await r.onExit?.();
      }
      return run.status === 'passed' ? 0 : 1;
    },
  };
}
