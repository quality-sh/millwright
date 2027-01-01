import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import ts from 'typescript';

export type UpdateSourceMethod = 'patch' | '3way' | 'overwrite';
export type AriaInlineUpdate = { file: string; line: number; column: number; snapshot: string };

const dynamicNumber = /\d{2,}|\d+:\d+|\d+[,.]\d+|\d+[hmsp]+\b/;

function toRegexLiteral(raw: string) {
  const escaped = raw.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const pattern = escaped.replace(/\d+[hmsp]+/g, '\\d+[hmsp]+').replace(/\d+/g, '\\d+');
  return `/${pattern}/`;
}

function unescapeDoubleQuoted(value: string) {
  return value.replace(/\\(["\\])/g, '$1');
}

function generalizeRoleQuoted(indent: string, role: string, rawName: string, rest: string, singleWrapped: boolean) {
  const decoded = singleWrapped ? rawName.replace(/''/g, "'") : rawName;
  const unescaped = unescapeDoubleQuoted(decoded);
  if (!dynamicNumber.test(unescaped)) return undefined;
  const regex = toRegexLiteral(unescaped);
  const body = `${role} ${regex}${rest}`;
  if (singleWrapped) return `${indent}- '${body.replace(/'/g, "''")}'`;
  return `${indent}- ${body}`;
}

function generalizeTextValue(indent: string, prefix: string, rawValue: string) {
  const trimmed = rawValue.trim();
  const isQuoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2;
  const unescaped = isQuoted ? unescapeDoubleQuoted(trimmed.slice(1, -1)) : trimmed;
  if (!dynamicNumber.test(unescaped)) return undefined;
  return `${indent}${prefix}: ${toRegexLiteral(unescaped)}`;
}

function generalizeAriaLine(line: string): string {
  const single = line.match(/^(\s*)- '([a-zA-Z0-9_-]+) "((?:\\.|[^"])*)"([^']*)'$/);
  if (single) return generalizeRoleQuoted(single[1], single[2], single[3], single[4], true) ?? line;
  const plain = line.match(/^(\s*)- ([a-zA-Z0-9_-]+) "((?:\\.|[^"])*)"(.*)$/);
  if (plain) return generalizeRoleQuoted(plain[1], plain[2], plain[3], plain[4], false) ?? line;
  const colon = line.match(/^(\s*)(- [a-zA-Z0-9_-]+):\s+(.+)$/);
  if (colon) return generalizeTextValue(colon[1], colon[2], colon[3]) ?? line;
  return line;
}

export function generalizeAriaSnapshot(yaml: string): string {
  return yaml.split('\n').map(generalizeAriaLine).join('\n');
}

function escapeTemplateContent(text: string) {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

function formatTemplateLiteral(snapshot: string, lineIndent: string) {
  const bodyIndent = lineIndent + '  ';
  const lines = escapeTemplateContent(snapshot)
    .split('\n')
    .map(l => `${bodyIndent}${l}`);
  return `\`\n${lines.join('\n')}\n${lineIndent}\``;
}

function formatThreeWay(oldText: string, snapshot: string, lineIndent: string) {
  const bodyIndent = lineIndent + '  ';
  const newLines = escapeTemplateContent(snapshot)
    .split('\n')
    .map(l => `${bodyIndent}${l}`)
    .join('\n');
  const inner = oldText.slice(1, -1);
  const oldBody = inner.replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  const parts = ['`', '<<<<<<< HEAD'];
  if (oldBody) parts.push(oldBody);
  parts.push('=======', newLines, '>>>>>>> SNAPSHOT', `${lineIndent}\``);
  return parts.join('\n');
}

function findAriaCallArg(sourceFile: ts.SourceFile, targetLine: number): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'toMatchAriaSnapshot') {
      const start = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile)).line + 1;
      const callStart = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      if (start === targetLine || callStart === targetLine) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          found = arg;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

type EditSpan = { start: number; end: number; replacement: string };

function lineIndentAt(source: string, pos: number) {
  const lineStart = source.lastIndexOf('\n', pos) + 1;
  const match = source.slice(lineStart).match(/^[ \t]*/);
  return match ? match[0] : '';
}

function buildFileEdits(file: string, source: string, updates: AriaInlineUpdate[], method: UpdateSourceMethod): string | undefined {
  const kind = file.endsWith('.tsx') || file.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const spans: EditSpan[] = [];
  const seen = new Set<number>();
  for (const update of updates) {
    const arg = findAriaCallArg(sf, update.line);
    if (!arg) continue;
    const start = arg.getStart(sf);
    if (seen.has(start)) continue;
    seen.add(start);
    const end = arg.getEnd();
    const indent = lineIndentAt(source, start);
    const replacement =
      method === '3way'
        ? formatThreeWay(source.slice(start, end), update.snapshot, indent)
        : formatTemplateLiteral(update.snapshot, indent);
    spans.push({ start, end, replacement });
  }
  if (!spans.length) return undefined;
  spans.sort((a, b) => b.start - a.start);
  let next = source;
  for (const s of spans) next = next.slice(0, s.start) + s.replacement + next.slice(s.end);
  return next === source ? undefined : next;
}

type DiffOp = { kind: 'eq' | 'del' | 'add'; text: string; oldLine: number; newLine: number };

function lcsOps(a: string[], b: string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      ops.push({ kind: 'eq', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
      ops.push({ kind: 'del', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
    } else {
      ops.push({ kind: 'add', text: b[j], oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  }
  return ops;
}

type HunkRange = { start: number; end: number };

function collectHunkRanges(ops: DiffOp[], context: number): HunkRange[] {
  const ranges: HunkRange[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind === 'eq') continue;
    const start = Math.max(0, i - context);
    const end = Math.min(ops.length - 1, i + context);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

function splitForPatch(text: string) {
  const trailingNewline = text.endsWith('\n');
  const lines = trailingNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  return { lines, trailingNewline };
}

const opPrefix = { eq: ' ', del: '-', add: '+' } as const;

function appendNoNewline(
  lines: string[],
  op: DiffOp,
  oldTotal: number,
  newTotal: number,
  oldNoNl: boolean,
  newNoNl: boolean,
) {
  if (oldNoNl && op.kind !== 'add' && op.oldLine === oldTotal && (op.kind === 'del' || newNoNl)) {
    lines.push('\\ No newline at end of file');
  } else if (newNoNl && op.kind === 'add' && op.newLine === newTotal) {
    lines.push('\\ No newline at end of file');
  }
}

function renderHunk(ops: DiffOp[], range: HunkRange, oldTotal: number, newTotal: number, oldNoNl: boolean, newNoNl: boolean) {
  const slice = ops.slice(range.start, range.end + 1);
  const oldCount = slice.filter(o => o.kind !== 'add').length;
  const newCount = slice.filter(o => o.kind !== 'del').length;
  const oldStart = oldCount ? slice.find(o => o.kind !== 'add')!.oldLine : 0;
  const newStart = newCount ? slice.find(o => o.kind !== 'del')!.newLine : 0;
  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`];
  for (const op of slice) {
    lines.push(`${opPrefix[op.kind]}${op.text}`);
    appendNoNewline(lines, op, oldTotal, newTotal, oldNoNl, newNoNl);
  }
  return lines.join('\n');
}

function unifiedFilePatch(relPath: string, oldText: string, newText: string): string {
  const a = splitForPatch(oldText);
  const b = splitForPatch(newText);
  const ops = lcsOps(a.lines, b.lines);
  const ranges = collectHunkRanges(ops, 3);
  const header = [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`];
  const hunks = ranges.map(r => renderHunk(ops, r, a.lines.length, b.lines.length, !a.trailingNewline, !b.trailingNewline));
  return [...header, ...hunks].join('\n') + '\n';
}

function dedupeUpdates(updates: AriaInlineUpdate[]): Map<string, AriaInlineUpdate[]> {
  const byFile = new Map<string, AriaInlineUpdate[]>();
  const keys = new Set<string>();
  for (const u of updates) {
    const key = `${u.file}:${u.line}:${u.column}`;
    if (keys.has(key)) continue;
    keys.add(key);
    const list = byFile.get(u.file) ?? [];
    list.push(u);
    byFile.set(u.file, list);
  }
  return byFile;
}

export function applyAriaInlineUpdates(
  updates: AriaInlineUpdate[],
  configDir: string,
  outputDir: string,
  method: UpdateSourceMethod,
) {
  if (!updates.length) return;
  const byFile = dedupeUpdates(updates);
  const patches: string[] = [];
  const changedFiles: string[] = [];
  for (const [file, list] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const original = readFileSync(file, 'utf8');
    const updated = buildFileEdits(file, original, list, method);
    if (!updated) continue;
    const rel = relative(configDir, file).split(sep).join('/');
    changedFiles.push(rel);
    if (method === 'patch') {
      patches.push(unifiedFilePatch(rel, original, updated));
    } else {
      writeFileSync(file, updated, 'utf8');
    }
  }
  if (!changedFiles.length) return;
  if (method === 'patch') {
    const patchFile = join(outputDir, 'rebaselines.patch');
    mkdirSync(dirname(patchFile), { recursive: true });
    writeFileSync(patchFile, patches.join('\n'), 'utf8');
    const relPatch = relative(configDir, patchFile).split(sep).join('/');
    console.log(`\nNew baselines created for:\n\n${changedFiles.map(f => `  ${f}`).join('\n')}\n\n  git apply ${relPatch}\n`);
  } else {
    console.log(`\nNew baselines created for:\n\n${changedFiles.map(f => `  ${f}`).join('\n')}\n`);
  }
}
