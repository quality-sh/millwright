import { stripVTControlCharacters } from 'node:util';
import type { Run } from './formats.ts';
import { failureDetails, formatted, label, type Chunk, type Diagnostic, type Result, type Step, type Test } from './results.ts';
import { ansi, failureHeader, formatAttachments, formatDuration } from './reporters.ts';

export type ListReporterOptions = {
  printSteps?: boolean;
  printFailuresInline?: boolean;
};

type TerminalScreen = {
  isTTY: boolean;
  width: number;
  height: number;
  debug: boolean;
};

function parseForceTty(raw: string): { isTTY: boolean; width: number; height: number } {
  const lower = raw.toLowerCase();
  if (lower === 'false' || lower === '0') return { isTTY: false, width: 80, height: 40 };
  const dims = raw.match(/^(\d+)x(\d+)$/);
  if (dims) return { isTTY: true, width: Number(dims[1]), height: Number(dims[2]) };
  const widthOnly = raw.match(/^(\d+)$/);
  if (widthOnly) {
    const n = Number(widthOnly[1]);
    return { isTTY: true, width: n > 1 ? n : 80, height: 40 };
  }
  return { isTTY: true, width: 80, height: 40 };
}

function terminalScreen(): TerminalScreen {
  const debug = process.env.PW_TEST_DEBUG_REPORTERS === '1';
  const forced = process.env.PLAYWRIGHT_FORCE_TTY;
  if (forced !== undefined && forced !== '') {
    return { ...parseForceTty(forced), debug };
  }
  return {
    isTTY: Boolean(process.stdout.isTTY),
    width: process.stdout.columns || 80,
    height: process.stdout.rows || 40,
    debug,
  };
}

function envPrintSteps(options?: ListReporterOptions): boolean {
  if (options?.printSteps !== undefined) return options.printSteps;
  const raw = process.env.PLAYWRIGHT_LIST_PRINT_STEPS;
  if (raw === undefined) return false;
  return !['0', 'false', ''].includes(raw.toLowerCase());
}

function statusMark(result: Result): string {
  if (result.status === 'skipped') return '  -  ';
  if (result.status === result.expectedStatus) return ansi.green('  ✓  ');
  return ansi.red('  ✘  ');
}

function truncateLine(prefix: string, body: string, suffix: string, width: number, isTTY: boolean): string {
  if (!isTTY || width <= 0) return `${prefix}${body}${suffix}`;
  const prefixLen = stripVTControlCharacters(prefix).length;
  const suffixLen = stripVTControlCharacters(suffix).length;
  const bodyPlain = stripVTControlCharacters(body);
  const avail = width - prefixLen - suffixLen;
  if (avail <= 0 || bodyPlain.length <= avail) return `${prefix}${body}${suffix}`;
  if (avail === 1) return `${prefix}…${suffix}`;
  return `${prefix}…${bodyPlain.slice(bodyPlain.length - (avail - 1))}${suffix}`;
}

function stepChain(step: Step): string[] {
  const parts: string[] = [];
  for (let cur: Step | undefined = step; cur; cur = cur.parent) {
    if (cur.category === 'test.step') parts.unshift(cur.title.split('\n')[0]);
  }
  return parts;
}

function renderInlineFailure(test: Test, index: number) {
  process.stdout.write(`\n${failureHeader(test, index, test.results.at(-1))}\n`);
  for (const r of test.results) {
    if (r.retry) process.stdout.write(`    Retry #${r.retry} ${'─'.repeat(10)}\n\n`);
    for (const text of failureDetails(test, r)) {
      process.stdout.write(`\n${text.replace(/^(?=.)/gm, '    ')}\n`);
    }
    for (const line of formatAttachments(r)) process.stdout.write(`${line}\n`);
  }
}

function countWrappedLines(text: string, width: number): number {
  const plain = stripVTControlCharacters(text);
  let rows = 0;
  for (const segment of plain.split('\n').slice(0, -1)) {
    rows += Math.max(1, Math.ceil(segment.length / Math.max(1, width)));
  }
  return rows;
}

export function listReporter(
  run: Run,
  summary: (run: Run, skippedFailures: ReadonlySet<Test>, inlineFailures: number) => void,
  options?: ListReporterOptions,
) {
  const screen = terminalScreen();
  const printSteps = envPrintSteps(options);
  const printInline = Boolean(options?.printFailuresInline);
  const stripAnsi = process.env.FORCE_COLOR === '0' || process.env.NO_COLOR !== undefined;
  const total = run.tests.length;
  const workers = run.plan.metadata.actualWorkers;

  let testIndex = 0;
  let lastRow = 0;
  let needNewLine = false;
  let inlineFailureCount = 0;
  const printedFailures = new Set<Test>();
  const testRows = new WeakMap<Result, { num: number; row: number; stepCount: number; hadOutput: boolean; partialOutput: boolean }>();
  const stepRows = new WeakMap<Step, { labelId: string; row: number; title: string }>();

  function writeLine(row: number | undefined, text: string): number {
    if (row === undefined || lastRow - row >= screen.height) {
      const assigned = lastRow++;
      const out = screen.debug ? `#${assigned} : ${text}\n` : `${text}\n`;
      process.stdout.write(out);
      needNewLine = false;
      return assigned;
    }
    if (screen.debug) {
      process.stdout.write(`#${row} : ${text}\n`);
      return row;
    }
    const delta = lastRow - row;
    process.stdout.write(`\x1b[${delta}A\x1b[2K${text}\x1b[22m\x1b[${delta}E`);
    return row;
  }

  function flushPartialNewline() {
    if (needNewLine) {
      process.stdout.write('\n');
      lastRow++;
      needNewLine = false;
    }
  }

  function testSuffix(result: Result, includeDuration: boolean): string {
    const retry = result.retry ? ` (retry #${result.retry})` : '';
    const dur = includeDuration && result.status !== 'skipped' ? ` (${formatDuration(result.duration)})` : '';
    return `${retry}${dur}`;
  }

  function writeOutput(stream: 'stdout' | 'stderr', chunk: Chunk, result?: Result) {
    if (run.plan.quiet) return;
    const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const text = stripAnsi ? stripVTControlCharacters(raw) : raw;
    process[stream].write(text);
    const meta = result ? testRows.get(result) : undefined;
    if (meta && text.length > 0) {
      meta.hadOutput = true;
      if (!text.endsWith('\n')) meta.partialOutput = true;
    }
    if (text.length > 0) {
      lastRow += countWrappedLines(text, screen.width);
      needNewLine = !text.endsWith('\n');
    }
  }

  function handleStepBegin(test: Test, result: Result, step: Step) {
    if (step.category !== 'test.step' || !screen.isTTY) return;
    const meta = testRows.get(result);
    if (!meta) return;
    const chain = stepChain(step).join(' › ');
    if (printSteps) {
      flushPartialNewline();
      const id = `${meta.num}.${++meta.stepCount}`;
      const title = `${test.title} › ${chain}`;
      const line = truncateLine(`     ${id} `, title, '', screen.width, true);
      const row = writeLine(undefined, line);
      stepRows.set(step, { labelId: id, row, title });
      return;
    }
    const line = truncateLine(`     ${meta.num} `, `${label(test)} › ${chain}`, testSuffix(result, false), screen.width, true);
    meta.row = writeLine(meta.row, line);
  }

  function handleStepEnd(test: Test, result: Result, step: Step) {
    if (step.category !== 'test.step') return;
    const meta = testRows.get(result);
    if (!meta) return;
    if (printSteps && screen.isTTY) {
      const info = stepRows.get(step);
      if (!info) return;
      const line = truncateLine(`     ${info.labelId} `, info.title, ` (${formatDuration(step.duration)})`, screen.width, true);
      writeLine(info.row, line);
      return;
    }
    if (printSteps && !screen.isTTY) {
      const id = `${meta.num}.${++meta.stepCount}`;
      const chain = stepChain(step).join(' › ');
      const line = `     ${id} ${label(test)} › ${chain} (${formatDuration(step.duration)})`;
      writeLine(undefined, line);
      return;
    }
    if (screen.isTTY) {
      const parentChain = step.parent ? stepChain(step.parent).join(' › ') : '';
      const body = parentChain ? `${label(test)} › ${parentChain}` : label(test);
      const line = truncateLine(`     ${meta.num} `, body, testSuffix(result, false), screen.width, true);
      meta.row = writeLine(meta.row, line);
    }
  }

  function maybePrintInlineFailure(test: Test, result: Result) {
    if (!printInline) return;
    const willRetry =
      result.status !== 'skipped' && result.status !== result.expectedStatus && !result.noRetry && result.retry < test.retries;
    if (willRetry) return;
    if (test.outcome() !== 'unexpected' && result.status !== 'interrupted') return;
    printedFailures.add(test);
    renderInlineFailure(test, ++inlineFailureCount);
  }

  return {
    printsToStdio: () => true,
    onBegin() {
      if (total) {
        console.log(`\nRunning ${total} test${total === 1 ? '' : 's'} using ${workers} worker${workers === 1 ? '' : 's'}\n`);
      }
    },
    onTestBegin(test: Test, result: Result) {
      const num = ++testIndex;
      if (screen.isTTY) {
        flushPartialNewline();
        const line = truncateLine(`     ${num} `, label(test), testSuffix(result, false), screen.width, true);
        const row = writeLine(undefined, line);
        testRows.set(result, { num, row, stepCount: 0, hadOutput: false, partialOutput: false });
      } else {
        testRows.set(result, { num, row: -1, stepCount: 0, hadOutput: false, partialOutput: false });
      }
    },
    onStepBegin: handleStepBegin,
    onStepEnd: handleStepEnd,
    onTestEnd(test: Test, result: Result) {
      const meta = testRows.get(result);
      const num = meta?.num ?? testIndex;
      const line = truncateLine(`${statusMark(result)}${num} `, label(test), testSuffix(result, true), screen.width, screen.isTTY);
      if (screen.isTTY && meta) {
        writeLine(meta.row, line);
        if (screen.debug && meta.partialOutput) {
          process.stdout.write('\n');
          lastRow++;
          needNewLine = false;
        }
      } else {
        writeLine(undefined, line);
      }
      maybePrintInlineFailure(test, result);
    },
    onStdOut(chunk: Chunk, _test?: Test, result?: Result) {
      writeOutput('stdout', chunk, result);
    },
    onStdErr(chunk: Chunk, _test?: Test, result?: Result) {
      writeOutput('stderr', chunk, result);
    },
    onError(error: Diagnostic) {
      console.error(formatted(error, run.plan.rootDir));
    },
    onEnd() {
      console.log();
      summary(run, printedFailures, inlineFailureCount);
    },
  };
}
