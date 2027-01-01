import { relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Attachment } from './dsl.ts';
import type { Run } from './formats.ts';
import { failureDetails, failedStepPath, formatted, label, type Diagnostic, type Result, type Test } from './results.ts';

function colorsEnabled() {
  if (process.env.FORCE_COLOR === '0' || process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR) return true;
  return Boolean(process.stdout.isTTY);
}

function wrapAnsi(code: string, close: string, text: string) {
  return colorsEnabled() ? `\x1b[${code}m${text}\x1b[${close}m` : text;
}

export const ansi = {
  green: (t: string) => wrapAnsi('32', '39', t),
  red: (t: string) => wrapAnsi('31', '39', t),
  yellow: (t: string) => wrapAnsi('33', '39', t),
  gray: (t: string) => wrapAnsi('90', '39', t),
  dim: (t: string) => wrapAnsi('2', '22', t),
  bold: (t: string) => wrapAnsi('1', '22', t),
};

export function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function separator(text = '', width = 100) {
  const plain = stripVTControlCharacters(text);
  const count = Math.max(10, width - plain.length - (plain ? 1 : 0));
  return plain ? `${text} ${'─'.repeat(count)}` : '─'.repeat(count);
}

type AttachmentGroup = {
  name: string;
  contentType: string;
  expected?: Attachment;
  actual?: Attachment;
  previous?: Attachment;
  diff?: Attachment;
  single?: Attachment;
};

function snapshotRole(name: string): { base: string; role: 'expected' | 'actual' | 'previous' | 'diff' } | undefined {
  const match = name.match(/^(.*)-(expected|actual|previous|diff)(\.[^./\\]+)?$/);
  if (!match) return;
  const role = match[2];
  if (role !== 'expected' && role !== 'actual' && role !== 'previous' && role !== 'diff') return;
  return { base: match[1] + (match[3] ?? ''), role };
}

function groupAttachments(attachments: Attachment[]): AttachmentGroup[] {
  const groups: AttachmentGroup[] = [];
  const byBase = new Map<string, AttachmentGroup>();
  for (const item of attachments) {
    const snap = snapshotRole(item.name);
    if (!snap) {
      groups.push({ name: item.name, contentType: item.contentType, single: item });
      continue;
    }
    let group = byBase.get(snap.base);
    if (!group) {
      group = { name: snap.base, contentType: item.contentType };
      byBase.set(snap.base, group);
      groups.push(group);
    }
    group[snap.role] = item;
  }
  return groups;
}

function relPath(filePath: string) {
  return relative(process.cwd(), filePath);
}

function formatSnapshotGroup(group: AttachmentGroup) {
  const lines: string[] = [];
  if (group.expected?.path) lines.push(`    Expected: ${relPath(group.expected.path)}`);
  if (group.actual?.path) lines.push(`    Received: ${relPath(group.actual.path)}`);
  if (group.previous?.path) lines.push(`    Previous: ${relPath(group.previous.path)}`);
  if (group.diff?.path) lines.push(`    Diff:     ${relPath(group.diff.path)}`);
  return lines;
}

function formatSingleAttachment(item: Attachment) {
  const lines: string[] = [];
  if (item.path) {
    const rel = relPath(item.path);
    lines.push(`    ${rel}`);
    if (item.name === 'trace') {
      const quoted = /\s/.test(rel) ? `"${rel}"` : rel;
      lines.push('    Usage:', '', `        npx playwright show-trace ${quoted}`, '');
    }
    return lines;
  }
  if (item.contentType.startsWith('text/') && item.body !== undefined) {
    const raw = Buffer.from(item.body).toString('utf8');
    const text = raw.length > 300 ? raw.slice(0, 300) + '...' : raw;
    if (text.length) {
      for (const line of text.split('\n')) lines.push(`    ${line}`);
    } else {
      lines.push('    ');
    }
  }
  return lines;
}

function isPrintableGroup(group: AttachmentGroup) {
  if (group.name.startsWith('_')) return false;
  if (group.actual?.path || group.expected?.path) return true;
  if (!group.single) return false;
  return Boolean(group.single.path || group.single.contentType.startsWith('text/'));
}

export function formatAttachments(result: Result): string[] {
  const lines: string[] = [];
  const groups = groupAttachments(result.attachments);
  let shown = 0;
  for (const group of groups) {
    if (group.single?.name === 'error-context' && group.single.path) {
      lines.push('', `    Error Context: ${relPath(group.single.path)}`);
      continue;
    }
    if (!isPrintableGroup(group)) continue;
    shown++;
    lines.push('', separator(`    attachment #${shown}: ${group.name} (${group.contentType})`));
    if (group.single) lines.push(...formatSingleAttachment(group.single));
    else lines.push(...formatSnapshotGroup(group));
    lines.push(separator('   '));
  }
  return lines;
}

export function slowTestFiles(run: Run): { file: string; project: string; duration: number }[] {
  const cfg = run.plan.reportSlowTests;
  if (!cfg) return [];
  const totals = new Map<string, { file: string; project: string; duration: number }>();
  for (const test of run.tests) {
    if (test.outcome() !== 'expected' || test.parallel) continue;
    const dur = test.results.reduce((sum, r) => sum + r.duration, 0);
    const key = `${test.projectName}\0${test.source}`;
    const entry = totals.get(key) ?? { file: test.source, project: test.projectName, duration: 0 };
    entry.duration += dur;
    totals.set(key, entry);
  }
  const slow = [...totals.values()]
    .filter(item => item.duration > cfg.threshold)
    .sort((a, b) => b.duration - a.duration);
  return cfg.max > 0 ? slow.slice(0, cfg.max) : slow;
}

export function failureHeader(test: Test, index: number, result?: Result) {
  const stepPath = result ? failedStepPath(result) : [];
  const suffix = stepPath.length ? ` › ${stepPath.join(' › ')}` : '';
  return separator(`  ${index}) ${label(test)}${suffix}`);
}

function escapeGitHubData(text: string) {
  return stripVTControlCharacters(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeGitHubProp(text: string) {
  return escapeGitHubData(text).replace(/,/g, '%2C');
}

function githubLog(type: 'error' | 'warning' | 'notice', message: string, opts: Record<string, string | number | undefined> = {}) {
  const props = Object.entries(opts)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${escapeGitHubProp(String(v))}`)
    .join(',');
  const prefix = props ? `::${type} ${props}::` : `::${type} ::`;
  process.stdout.write(`${prefix}${escapeGitHubData(message)}\n`);
}

function workspaceRel(filePath: string) {
  const base = process.env.GITHUB_WORKSPACE;
  if (base) return relative(base, filePath);
  return relative(process.cwd(), filePath);
}

function githubVerdict(t: Test) {
  if (t.results.at(-1)?.status === 'interrupted') return 'interrupted';
  const map: Record<string, string> = { expected: 'passed', unexpected: 'failed', flaky: 'flaky', skipped: 'skipped' };
  return map[t.outcome()] ?? 'skipped';
}

function githubSummaryLines(run: Run) {
  const counts: Record<string, number> = { failed: 0, interrupted: 0, flaky: 0, skipped: 0, passed: 0 };
  for (const t of run.tests) counts[githubVerdict(t)]++;
  const lines: string[] = [];
  for (const kind of ['failed', 'interrupted', 'flaky', 'skipped', 'passed']) {
    if (!counts[kind]) continue;
    const suffix = kind === 'passed' ? ` (${formatDuration(run.duration)})` : '';
    lines.push(`  ${counts[kind]} ${kind}${suffix}`);
  }
  return lines.join('\n') || '  0 passed';
}

function emitGitHubFailure(test: Test, index: number, needsNewline: boolean) {
  const title = label(test);
  const header = failureHeader(test, index, test.results.at(-1));
  if (needsNewline) process.stdout.write('\n');
  for (const result of test.results) {
    if (result.status === result.expectedStatus || result.status === 'skipped') continue;
    const retryLines = result.retry ? ['', separator(`    Retry #${result.retry}`)] : [];
    const messages = failureDetails(test, result);
    for (let i = 0; i < messages.length; i++) {
      const err = result.errors[i];
      const loc = err?.location;
      const body = [header, ...retryLines, '', messages[i].replace(/^(?=.)/gm, '    ')].join('\n');
      githubLog('error', body, {
        file: workspaceRel(loc?.file ?? test.location.file),
        title,
        line: loc?.line,
        col: loc?.column,
      });
    }
  }
}

export function githubReporter(run: Run, sharedWithDot: boolean) {
  let failureIndex = 0;
  return {
    printsToStdio: () => true,
    onTestEnd(test: Test, result: Result) {
      const willRetry = result.status !== 'skipped' && result.status !== result.expectedStatus && result.retry < test.retries;
      if (willRetry) return;
      if (test.outcome() === 'unexpected' || result.status === 'interrupted') {
        emitGitHubFailure(test, ++failureIndex, sharedWithDot);
      }
    },
    onError(error: Diagnostic) {
      githubLog('error', formatted(error, run.plan.rootDir));
    },
    onEnd() {
      for (const slow of slowTestFiles(run)) {
        const filePath = workspaceRel(slow.file);
        githubLog('warning', `${filePath} took ${formatDuration(slow.duration)}`, { title: 'Slow Test', file: filePath });
      }
      githubLog('notice', githubSummaryLines(run), { title: '🎭 Playwright Run Summary' });
    },
  };
}
