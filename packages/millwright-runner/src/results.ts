import { relative } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import type { Identity, Status } from './dsl.ts';
import type { Case, Group, Plan } from './plan.ts';
import type { Outcome } from './host.ts';

export type Diagnostic = Outcome['errors'][number];
function snippet({ file, line, column }: Location) {
  try {
    const lines = readFileSync(file, 'utf8').split('\n');
    const start = Math.max(0, line - 3);
    const width = String(Math.min(lines.length, line + 2)).length;
    const frame = lines.slice(start, line + 2).map((text, i) => {
      const n = start + i + 1;
      const prefix = `${String(n).padStart(width)} | `;
      if (n !== line) {
        return `  ${prefix}${text}`;
      }
      return `> ${prefix}${text}\n  ${' '.repeat(width)} | ${' '.repeat(Math.max(0, column - 1))}^`;
    });
    return frame.join('\n');
  } catch {
    return;
  }
}
export function diagnostic(error: Diagnostic): Diagnostic {
  if (!error.stack) {
    return error;
  }
  const lines = error.stack.replaceAll(/\?mw_slot=-?\d+/g, '').split('\n');
  const frames = lines.filter(
    (line) =>
      !line.startsWith('    at ') ||
      (!line.includes('node:') &&
        !line.includes('/node_modules/') &&
        !line.includes(import.meta.dirname + '/')),
  );
  const match = frames
    .find((line) => line.startsWith('    at '))
    ?.match(/(file:\/\/\/.*?|\/[^()]+):(\d+):(\d+)\)?$/);
  const stack = frames.join('\n');
  if (!match) {
    return { ...error, stack };
  }
  const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
  const location = { file, line: Number(match[2]), column: Number(match[3]) };
  return { ...error, stack, location, snippet: snippet(location) };
}
export function formatted(error: Diagnostic) {
  if (!error.snippet) {
    return error.stack ?? error.message;
  }
  const [head, ...frames] = (error.stack ?? error.message).split('\n    at ');
  return [head, error.snippet, frames.map((f) => '    at ' + f).join('\n')].join('\n\n');
}
export type Chunk = string | Buffer;
export type Event =
  | { kind: 'output'; stream: 'stdout' | 'stderr'; chunk: string | Uint8Array; slot?: number }
  | {
      kind: 'begin' | 'end';
      slot: number;
      id: number;
      parent?: number;
      title: string;
      category: string;
      time: number;
      error?: Diagnostic;
    };
export type Step = {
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
  child(title: string, type: string, location?: Location) {
    let child = this.suites.find((s) => s.title === title && s.location?.line === location?.line);
    if (!child) {
      child = new Suite(title, type, this, location);
      this.suites.push(child);
      this.entries.push(child);
    }
    return child;
  }
}
export class Test {
  id: string;
  parent: Suite;
  title: string;
  location: Location;
  results: Result[] = [];
  expectedStatus: Status = 'passed';
  repeatEachIndex: number;
  retries: number;
  timeout: number;
  tags: string[];
  annotations: Identity['annotations'];
  projectName: string;
  constructor(parent: Suite, g: Group, t: Case) {
    this.parent = parent;
    this.location = { file: g.file, line: t.line, column: t.column };
    this.id = createHash('sha1')
      .update(JSON.stringify([t.titlePath, g.repeat, t.index]))
      .digest('hex');
    this.projectName = g.project;
    this.repeatEachIndex = g.repeat;
    this.title = t.title;
    this.retries = t.retries;
    this.timeout = t.timeout;
    this.tags = t.tags;
    this.annotations = t.annotations;
    if (t.skip) {
      this.expectedStatus = 'skipped';
    } else if (t.fail) {
      this.expectedStatus = 'failed';
    }
    parent.tests.push(this);
    parent.entries.push(this);
  }
  titlePath() {
    return [...this.parent.titlePath(), this.title];
  }
  outcome() {
    const attempts = this.results.filter((r) => r.status !== 'skipped' && r.status !== 'interrupted');
    if (!attempts.length) {
      return 'skipped';
    }
    const passed = attempts.filter((r) => r.status === r.expectedStatus).length;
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
  for (const g of plan.groups) {
    const project = suite.child(g.project, 'project');
    const file = project.child(relative(plan.rootDir, g.file), 'file', { file: g.file, line: 0, column: 0 });
    for (const t of g.tests) {
      const parent = t.parents.reduce(
        (s, p) => s.child(p.title, 'describe', { file: g.file, line: p.line, column: p.column }),
        file,
      );
      tests.set(t, new Test(parent, g, t));
    }
  }
  return { suite, tests };
}
export function label(test: Test) {
  const { file, line, column } = test.location;
  const project = test.projectName ? `[${test.projectName}] › ` : '';
  return `${project}${relative(process.cwd(), file)}:${line}:${column} › ${test.titlePath().slice(3).join(' › ')}`;
}
