import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
import { types } from 'node:util';
import { tokenizer, tokTypes, type Position } from 'acorn';
import type { Attachment, Identity, Status } from './dsl.ts';
import type { Case, Group, Plan } from './plan.ts';
import type { Outcome } from './host.ts';

export type Diagnostic = Outcome['errors'][number];
const sources = new Map<string, string[]>();
function sourceLines(file: string) {
  try {
    let lines = sources.get(file);
    if (!lines) {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 256 * 1024) {
        return;
      }
      if (sources.size >= 8) {
        sources.clear();
      }
      lines = readFileSync(file, 'utf8').split('\n');
      sources.set(file, lines);
    }
    return lines;
  } catch {
    return;
  }
}
function snippet({ line, column }: Location, lines: string[]) {
  column = Math.min(300, column);
  const start = Math.max(0, line - 3);
  const end = Math.min(lines.length, line + 3);
  const width = String(end).length;
  const frame = lines.slice(start, end).map((text, i) => {
    text = text.slice(0, 300);
    const n = start + i + 1;
    const prefix = `${String(n).padStart(width)} |${text ? ' ' : ''}`;
    if (n !== line) {
      return `  ${prefix}${text}`;
    }
    return `> ${prefix}${text}\n  ${' '.repeat(width)} | ${' '.repeat(Math.max(0, column - 1))}^`;
  });
  return frame.join('\n');
}
function assignmentSite(location: Location, lines: string[]) {
  const { file, line, column } = location;
  if (!lines[line - 1]?.slice(column - 1, column + 3).includes('=')) return location;
  let previous: Position | undefined;
  const offset = lines.slice(0, line - 1).reduce((n, text) => n + text.length + 1, column - 1);
  try {
    const tokens = tokenizer(lines.join('\n'), {
      ecmaVersion: 'latest', locations: true,
      onComment: (_block, _text, _start, _end, start) => { previous = start; },
    });
    for (const token of tokens) {
      if (token.start > offset) break;
      if (token.start === offset && previous && (token.type === tokTypes.eq || token.type === tokTypes.assign))
        return { file, line: previous.line, column: previous.column + 1 };
      previous = token.loc!.end;
    }
  } catch {
    return location;
  }
  return location;
}
function mappedStack(stack: string, files: ReadonlySet<string>, frame?: NodeJS.CallSite) {
  const name = frame?.getFileName();
  const line = frame?.getLineNumber();
  const column = frame?.getColumnNumber();
  if (!name || !line || !column) return stack;
  const file = name.startsWith('file:///') ? fileURLToPath(name) : name;
  if (!files.has(file)) return stack;
  const source = sourceLines(file);
  if (!source) return stack;
  const site = { file, line, column };
  const location = assignmentSite(site, source);
  if (site === location) return stack;
  const rendered = String(frame);
  const mapped = rendered.replace(/:\d+:\d+(?=\)?$)/, `:${location.line}:${location.column}`);
  return stack.replace(`\n    at ${rendered}`, () => `\n    at ${mapped}`);
}
export function installSourceLocations(files: ReadonlySet<string>) {
  const descriptor = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
  if (!descriptor?.writable || typeof descriptor.value !== 'function') return;
  const prepare = Error.prepareStackTrace;
  const assignmentErrors = new Set([TypeError.prototype, ReferenceError.prototype]);
  Error.prepareStackTrace = (error, frames) => {
    const stack = prepare(error, frames);
    try {
      if (typeof stack === 'string' && !types.isProxy(error) && assignmentErrors.has(Object.getPrototypeOf(error)))
        return mappedStack(stack, files, frames[0]);
    } catch {
      return stack;
    }
    return stack;
  };
}
function internalFrame(line: string) {
  return (
    line.includes('node:') ||
    line.includes(import.meta.dirname + '/') ||
    /\/node_modules\/(?:@playwright|playwright(?:-core)?)\//.test(line)
  );
}
export function diagnostic(error: Diagnostic): Diagnostic {
  const cause = error.cause ? diagnostic(error.cause) : undefined;
  if (!error.stack) {
    return cause ? { ...error, cause } : error;
  }
  const lines = error.stack.replaceAll(/\?mw_slot=-?\d+/g, '').split('\n');
  const frames = lines.filter((line) => !line.startsWith('    at ') || !internalFrame(line));
  const stackFrames = frames.filter((line) => line.startsWith('    at '));
  const preferred = stackFrames.find((line) => !line.includes('/node_modules/')) ?? stackFrames[0];
  const match = preferred?.match(/(file:\/\/\/.*?|\/[^()]+):(\d+):(\d+)\)?$/);
  const stack = frames.join('\n');
  if (!match) {
    return { ...error, stack, cause };
  }
  const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
  const location = { file, line: Number(match[2]), column: Number(match[3]) };
  const source = sourceLines(file);
  return { ...error, stack, location, snippet: source && snippet(location, source), cause };
}
export function onErrorDiagnostic(raw: Diagnostic, rootDir: string): Diagnostic {
  const error = diagnostic(raw);
  if (error.snippet && error.location) {
    const file = relative(rootDir, error.location.file);
    return { ...error, snippet: `   at ${file}:${error.location.line}\n\n${error.snippet}` };
  }
  return error;
}
export function formatted(error: Diagnostic, root?: string): string {
  const body = formatSingleError(error, root);
  if (!error.cause) return body;
  return `${body}\n\n[cause]: ${formatted(error.cause, root)}`;
}
function formatSingleError(error: Diagnostic, root?: string) {
  const text = error.message ?? error.value ?? '';
  if (!error.snippet) {
    return error.stack ?? text;
  }
  const [head, ...frames] = (error.stack ?? text).split('\n    at ');
  const site =
    root && error.location && !error.snippet.startsWith('   at ')
      ? [`   at ${relative(root, error.location.file)}:${error.location.line}`]
      : [];
  return [head, ...site, error.snippet, frames.map((f) => '    at ' + f).join('\n')].join('\n\n');
}
export function failureDetails(test: Test, result: Result) {
  const messages = result.errors.map(error => formatted(error));
  if (result.status === 'passed' && test.expectedStatus === 'failed')
    messages.unshift('Expected to fail, but passed.');
  if (result.status === 'interrupted') messages.unshift('Test was interrupted.');
  return messages;
}
export type Chunk = string | Buffer;
export type Event =
  | { kind: 'output'; stream: 'stdout' | 'stderr'; chunk: string | Uint8Array; attemptId?: number }
  | { kind: 'attachment'; attemptId: number; index: number; attachment: Attachment }
  | (Pick<Step, 'title' | 'category' | 'error' | 'location' | 'annotations'> & {
      kind: 'begin' | 'end';
      attemptId: number;
      id: number;
      parent?: number;
      time: number;
      attachmentIndices?: number[];
    });
export type Step = {
  location?: Location;
  annotations?: { type: string; description?: string }[];
  attachments: Attachment[];
  title: string;
  category: string;
  startTime: Date;
  duration: number;
  error?: Diagnostic;
  steps: Step[];
  parent?: Step;
  titlePath: () => string[];
};
export type Result = Identity &
  Outcome & {
    stdout: Chunk[];
    stderr: Chunk[];
    steps: Step[];
    error?: Diagnostic;
    startTime: Date;
    duration: number;
  };
type Location = { file: string; line: number; column: number };
export class Suite {
  title: string;
  type: string;
  parent?: Suite;
  location?: Location;
  tests: Test[] = [];
  suites: Suite[] = [];
  #children = new Map<string, Suite>();
  entries: (Suite | Test)[] = [];
  constructor(title = '', type = 'root', parent?: Suite, location?: Location) {
    this.title = title;
    this.type = type;
    this.parent = parent;
    this.location = location;
  }
  titlePath(): string[] {
    return [...(this.parent?.titlePath() ?? []), this.title];
  }
  allTests(): Test[] {
    return this.entries.flatMap((e) => (e instanceof Suite ? e.allTests() : [e]));
  }
  child(title: string, type: string, location?: Location, identity = title) {
    const key = JSON.stringify([identity, location?.file, location?.line, location?.column]);
    let child = this.#children.get(key);
    if (!child) {
      child = new Suite(title, type, this, location);
      this.#children.set(key, child);
      this.suites.push(child);
      this.entries.push(child);
    }
    return child;
  }
}
export interface Test extends Pick<Case, 'title' | 'retries' | 'timeout' | 'tags' | 'annotations'> {}
export class Test {
  #blocked: boolean;
  #ownTags: string[];
  id: string;
  parent: Suite;
  location: Location;
  source: string;
  results: Result[] = [];
  expectedStatus: Status = 'passed';
  repeatEachIndex: number;
  projectName: string;
  projectId: string;
  parallel: boolean;
  constructor(parent: Suite, g: Group, t: Case, root: string) {
    this.#blocked = g.phase < 0;
    this.#ownTags = t.ownTags;
    this.parent = parent;
    this.location = { ...t.location };
    this.source = relative(root, t.location.file);
    this.id = t.id;
    this.projectId = g.project;
    this.projectName = t.titlePath[0];
    this.repeatEachIndex = g.repeat;
    this.parallel = t.parallel;
    const { title, retries, timeout, tags, annotations } = t;
    Object.assign(this, { title, retries, timeout, tags, annotations });
    if (t.skip) {
      this.expectedStatus = 'skipped';
    }
    parent.tests.push(this);
    parent.entries.push(this);
  }
  titlePath() {
    return [...this.parent.titlePath(), this.title];
  }
  displayTags() {
    return this.#ownTags;
  }
  block() {
    this.#blocked = true;
  }
  outcome() {
    if (this.#blocked && !this.results.length) return 'skipped';
    if (!this.results.length) {
      return 'unexpected';
    }
    const attempts = this.results.filter((r) => r.status !== 'skipped' && r.status !== 'interrupted');
    if (!attempts.length) {
      return 'skipped';
    }
    if (this.expectedStatus === 'skipped' && this.results.some(r => r.status === 'skipped')) return 'flaky';
    const passed = attempts.filter((r) => r.status === this.expectedStatus).length;
    if (!passed) {
      return 'unexpected';
    }
    return passed === attempts.length ? 'expected' : 'flaky';
  }
  ok() {
    return this.outcome() !== 'unexpected';
  }
}
export function catalog(plan: Plan) {
  const suite = new Suite();
  const tests = new Map<Case, Test>();
  const files = Map.groupBy(plan.groups, g => JSON.stringify([g.project, g.file, g.repeat]));
  for (const groups of files.values()) {
    const first = groups[0];
    const project = suite.child(first.tests[0].titlePath[0], 'project', undefined, first.project);
    const file = project.child(first.tests[0].titlePath[1], 'file', { file: first.tests[0].suiteFile, line: 0, column: 0 });
    const cases = groups.flatMap(g => g.tests.map(t => ({g, t})));
    for (const {g, t} of cases.sort((a,b) => a.t.index - b.t.index)) {
      const parent = t.parents.reduce(
        (s, p) => s.child(p.title, 'describe', { file: p.file, line: p.line, column: p.column }),
        file,
      );
      tests.set(t, new Test(parent, g, t, plan.rootDir));
    }
  }
  return { suite, tests };
}
export function label(test: Test) {
  const { line, column } = test.location;
  const project = test.projectName ? `[${test.projectName}] › ` : '';
  const path = test.titlePath().slice(3).join(' › ');
  const extra = test.displayTags().filter(tag => !path.includes(tag)).join(' ');
  return `${project}${test.source}:${line}:${column} › ${path}${extra ? ' ' + extra : ''}`;
}
export function failedStepPath(result: Result): string[] {
  const path: string[] = [];
  let list = result.steps;
  while (list.length) {
    const failed = list.filter(s => s.error);
    if (failed.length !== 1 || failed[0].category !== 'test.step') break;
    path.push(failed[0].title.split('\n')[0]);
    list = failed[0].steps;
  }
  return path;
}
