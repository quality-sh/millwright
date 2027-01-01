import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getCallSites } from 'node:util';
import type { Locator, Page } from 'playwright-core';
import { info } from './dsl.ts';
import { generalizeAriaSnapshot } from './aria-patch.ts';
import { writeAtomicSync, type Matcher } from './snapshots.ts';

export type AriaChildrenMode = 'contain' | 'equal' | 'deep-equal';
export type AriaSnapshotConfig = { pathTemplate?: string; children?: AriaChildrenMode };

type AriaNode = {
  label: string;
  children: AriaNode[];
  indent: number;
  childrenMode?: AriaChildrenMode;
};

function parseChildrenDirective(trimmed: string): AriaChildrenMode | undefined {
  const match = trimmed.match(/^-\s+\/children:\s*(contain|equal|deep-equal)\s*$/);
  if (!match) return undefined;
  const mode = match[1];
  if (mode === 'contain' || mode === 'equal' || mode === 'deep-equal') return mode;
  return undefined;
}

function parseAriaTree(text: string): AriaNode {
  const root: AriaNode = { label: '', children: [], indent: -1 };
  const stack = [root];
  for (const line of text.split('\n')) {
    const indent = line.search(/\S/);
    if (indent < 0) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const directive = parseChildrenDirective(trimmed);
    if (directive) {
      stack[stack.length - 1].childrenMode = directive;
      continue;
    }
    const node: AriaNode = { label: trimmed.replace(/:$/, ''), children: [], indent };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}

function stripOuterSingleQuotes(label: string) {
  if (label.startsWith("- '") && label.endsWith("'") && label.length >= 4) {
    return `- ${label.slice(3, -1).replace(/''/g, "'")}`;
  }
  return label;
}

function normalizeYamlValue(label: string) {
  const unquoted = stripOuterSingleQuotes(label);
  const colon = unquoted.match(/^(- [a-zA-Z0-9_-]+):\s+"((?:\\.|[^"])*)"$/);
  if (colon) return `${colon[1]}: ${colon[2].replace(/\\(["\\])/g, '$1')}`;
  return unquoted;
}

function labelMatches(expectedRaw: string, actualRaw: string): boolean {
  const expected = normalizeYamlValue(expectedRaw);
  const actual = normalizeYamlValue(actualRaw);
  const regexMatch = expected.match(/^(.*?)\/((?:\\.|[^/])+)\/([dgimsuvy]*)(.*)$/);
  if (regexMatch) {
    const [, prefix, pattern, flags, suffix] = regexMatch;
    if (!actual.startsWith(prefix) || !actual.endsWith(suffix)) return false;
    const raw = actual.slice(prefix.length, actual.length - suffix.length);
    const value = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/g, '$1') : raw;
    return new RegExp(pattern, flags).test(value);
  }
  if (actual === expected || actual.startsWith(expected + ' ') || actual.startsWith(expected + ':')) return true;
  return false;
}

function effectiveMode(node: AriaNode, inherited: AriaChildrenMode, isRoot: boolean): AriaChildrenMode {
  if (node.childrenMode) return node.childrenMode;
  if (isRoot) return inherited;
  return inherited === 'deep-equal' ? 'deep-equal' : 'contain';
}

function matchChildrenEqual(expected: AriaNode, actual: AriaNode, childMode: AriaChildrenMode): boolean {
  if (expected.children.length !== actual.children.length) return false;
  for (let i = 0; i < expected.children.length; i++) {
    const expChild = expected.children[i];
    const actChild = actual.children[i];
    if (!labelMatches(expChild.label, actChild.label)) return false;
    if (!matchNode(expChild, actChild, childMode, false)) return false;
  }
  return true;
}

function matchChildrenContain(expected: AriaNode, actual: AriaNode, childMode: AriaChildrenMode): boolean {
  let index = 0;
  for (const actChild of actual.children) {
    const expChild = expected.children[index];
    if (!expChild) break;
    if (labelMatches(expChild.label, actChild.label) && matchNode(expChild, actChild, childMode, false)) {
      index++;
    }
  }
  return index === expected.children.length;
}

function matchNode(expected: AriaNode, actual: AriaNode, inherited: AriaChildrenMode, isRoot: boolean): boolean {
  const mode = effectiveMode(expected, inherited, isRoot);
  const nextInherited: AriaChildrenMode = mode === 'deep-equal' ? 'deep-equal' : 'contain';
  if (mode === 'equal' || mode === 'deep-equal') return matchChildrenEqual(expected, actual, nextInherited);
  return matchChildrenContain(expected, actual, nextInherited);
}

function matchesAriaTemplate(expected: string, actual: string, globalMode: AriaChildrenMode): boolean {
  const template = parseAriaTree(expected);
  const actualTree = parseAriaTree(actual);
  if (!template.children.length) return !actual.trim();
  const rootMode = effectiveMode(template, globalMode, true);
  if (rootMode === 'equal' || rootMode === 'deep-equal') {
    return matchNode(template, actualTree, rootMode, true);
  }
  function search(node: AriaNode): boolean {
    return matchNode(template, node, 'contain', true) || node.children.some(search);
  }
  return search(actualTree);
}

function normalizeIndent(text: string): string[] {
  const raw = text.split('\n').filter(l => l.trim().length > 0 && !parseChildrenDirective(l.trim()));
  if (!raw.length) return [];
  const minIndent = Math.min(...raw.map(l => l.search(/\S/)));
  return raw.map(l => l.slice(minIndent));
}

function ariaDiff(expected: string, actual: string): string {
  const a = normalizeIndent(expected);
  const b = actual.split('\n').filter(l => l.length > 0);
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  return out.join('\n');
}

function receiverLabel(target: Locator | Page) {
  return 'goto' in target ? 'page' : 'locator';
}

function formatAriaFailure(
  target: Locator | Page,
  expected: string | RegExp,
  actual: string | undefined,
  timeout: number,
  notFound: boolean,
) {
  const name = receiverLabel(target);
  const lines = [`expect(${name}).toMatchAriaSnapshot(expected) failed`, ''];
  if (notFound) {
    lines.push(`Expected: ${JSON.stringify(String(expected))}`, 'Error: element(s) not found');
  } else if (typeof expected === 'string' && actual !== undefined) {
    lines.push('- Expected', '+ Received', '', ariaDiff(expected, actual));
  } else {
    lines.push(`Expected: ${String(expected)}`, `Received: ${actual ?? ''}`);
  }
  lines.push('', `Timeout:  ${timeout}ms`, 'Call log:', `  - Expect "toMatchAriaSnapshot" with timeout ${timeout}ms`);
  return lines.join('\n');
}

function ariaCallSite() {
  for (const site of getCallSites(30)) {
    const raw = site.scriptName.replace(/\?mw_slot=-?\d+$/, '');
    const file = raw.startsWith('file:///') ? fileURLToPath(raw) : raw;
    if (isAbsolute(file) && !file.startsWith(import.meta.dirname + sep) && !file.includes('/node_modules/')) {
      return { file, line: site.lineNumber, column: site.columnNumber };
    }
  }
  return { file: info().file, line: 1, column: 1 };
}

type CaptureResult = { actual?: string; notFound: boolean };

async function captureAria(target: Locator | Page, timeout: number): Promise<CaptureResult> {
  try {
    const effective = timeout < 50 ? 500 : Math.ceil(timeout);
    const actual = await target.ariaSnapshot({ timeout: effective });
    return { actual, notFound: false };
  } catch (e) {
    const msg = String(e);
    if (msg.includes('Timeout') || msg.includes('waiting for')) return { notFound: true };
    throw e;
  }
}

async function pollAria(
  target: Locator | Page,
  expected: string | RegExp,
  isNot: boolean,
  timeout: number,
  childrenMode: AriaChildrenMode,
) {
  const end = performance.now() + timeout;
  let lastActual: string | undefined;
  let i = 0;
  const intervals = [60, 120, 250];
  do {
    const left = Math.max(1, end - performance.now());
    const cap = await captureAria(target, lastActual === undefined ? left : Math.max(left, 200));
    if (cap.actual !== undefined) {
      lastActual = cap.actual;
      const matched =
        expected instanceof RegExp
          ? (expected.lastIndex = 0, expected.test(cap.actual.trim()))
          : matchesAriaTemplate(expected, cap.actual, childrenMode);
      if (matched !== isNot) return { matched: true, actual: cap.actual, notFound: false };
    }
    const remaining = end - performance.now();
    if (remaining <= 0) break;
    await delay(Math.ceil(Math.min(remaining, intervals[Math.min(i++, intervals.length - 1)])));
  } while (true);
  return { matched: false, actual: lastActual, notFound: lastActual === undefined };
}

function resolveAriaFilePath(name?: string) {
  const test = info();
  const primary = test.resolveSnapshot('aria', name).path;
  if (!name && !existsSync(primary) && primary.endsWith('.aria.yml')) {
    const legacy = primary.slice(0, -'.aria.yml'.length) + '.yml';
    if (existsSync(legacy)) return legacy;
  }
  return primary;
}

async function handleMissingAriaFile(
  matcher: Matcher,
  target: Locator | Page,
  filePath: string,
  relPath: string,
  timeout: number,
) {
  const test = info();
  const mode = test.config.updateSnapshots;
  const cap = await captureAria(target, timeout);
  if (cap.notFound || cap.actual === undefined) {
    return { pass: matcher.isNot, message: () => formatAriaFailure(target, '', undefined, timeout, true) };
  }
  if (mode === 'none') {
    return { pass: matcher.isNot, message: () => `A snapshot doesn't exist at ${relPath}.` };
  }
  writeAtomicSync(filePath, cap.actual);
  if (mode === 'all' || mode === 'changed') {
    console.log(`A snapshot is generated at ${relPath}.`);
    return { pass: !matcher.isNot, message: () => '' };
  }
  test.noRetry = true;
  test.record(new Error(`A snapshot doesn't exist at ${relPath}, writing actual.`));
  return { pass: !matcher.isNot, message: () => '' };
}

function writeUpdatedAriaFile(filePath: string, relPath: string, actual: string) {
  writeAtomicSync(filePath, actual);
  console.log(`A snapshot is generated at ${relPath}.`);
}

async function matchAriaFile(
  matcher: Matcher,
  target: Locator | Page,
  name: string | undefined,
  timeout: number,
  childrenMode: AriaChildrenMode,
) {
  const test = info();
  const mode = test.config.updateSnapshots;
  const filePath = resolveAriaFilePath(name);
  const relPath = relative(test.project.testDir, filePath);
  if (!existsSync(filePath)) return handleMissingAriaFile(matcher, target, filePath, relPath, timeout);
  const expected = readFileSync(filePath, 'utf8');
  const res = await pollAria(target, expected, matcher.isNot, timeout, childrenMode);
  if (res.matched) {
    if (!matcher.isNot && mode === 'all' && res.actual !== undefined) writeUpdatedAriaFile(filePath, relPath, res.actual);
    return { pass: !matcher.isNot, message: () => '' };
  }
  const canUpdate = !matcher.isNot && (mode === 'all' || mode === 'changed') && !res.notFound && res.actual !== undefined;
  if (canUpdate) {
    writeUpdatedAriaFile(filePath, relPath, res.actual!);
    return { pass: true, message: () => '' };
  }
  return { pass: matcher.isNot, message: () => formatAriaFailure(target, expected, res.actual, timeout, res.notFound) };
}

async function handleEmptyInline(
  target: Locator | Page,
  timeout: number,
  site: { file: string; line: number; column: number },
) {
  const test = info();
  const cap = await captureAria(target, timeout);
  if (cap.notFound || cap.actual === undefined) {
    return { pass: false, message: () => formatAriaFailure(target, '', undefined, timeout, true) };
  }
  test.ariaUpdates.push({ ...site, snapshot: generalizeAriaSnapshot(cap.actual) });
  if (test.config.updateSnapshots === 'missing') {
    test.noRetry = true;
    test.record(new Error('A snapshot is not provided, generating new baseline.'));
  }
  return { pass: true, message: () => '' };
}

function recordInlineBaseline(site: { file: string; line: number; column: number }, actual: string) {
  info().ariaUpdates.push({ ...site, snapshot: generalizeAriaSnapshot(actual) });
}

function inlinePatchEligible(expected: string | RegExp, isNot: boolean, res: { notFound: boolean; actual?: string }) {
  return typeof expected === 'string' && !isNot && !res.notFound && res.actual !== undefined;
}

async function matchAriaInline(
  matcher: Matcher,
  target: Locator | Page,
  expected: string | RegExp,
  timeout: number,
  childrenMode: AriaChildrenMode,
  site: { file: string; line: number; column: number },
) {
  const mode = info().config.updateSnapshots;
  if (typeof expected === 'string' && !expected.trim() && !matcher.isNot && mode !== 'none') {
    return handleEmptyInline(target, timeout, site);
  }
  const res = await pollAria(target, expected, matcher.isNot, timeout, childrenMode);
  const canPatch = inlinePatchEligible(expected, matcher.isNot, res);
  if (res.matched) {
    if (canPatch && mode === 'all') recordInlineBaseline(site, res.actual!);
    return { pass: !matcher.isNot, message: () => '' };
  }
  if (canPatch && (mode === 'all' || mode === 'changed')) {
    recordInlineBaseline(site, res.actual!);
    return { pass: true, message: () => '' };
  }
  return { pass: matcher.isNot, message: () => formatAriaFailure(target, expected, res.actual, timeout, res.notFound) };
}

type AriaInput = string | RegExp | { name?: string; timeout?: number } | undefined;

export async function matchAriaSnapshot(
  this: Matcher,
  target: Locator | Page,
  input?: AriaInput,
  opts: { timeout?: number } = {},
) {
  const test = info();
  if (test.project.ignoreSnapshots) return { pass: !this.isNot, message: () => '' };
  const childrenMode: AriaChildrenMode = test.project.ariaChildren ?? 'contain';
  const isInline = typeof input === 'string' || input instanceof RegExp;
  const timeout = isInline ? (opts.timeout ?? test.expectTimeout) : (input?.timeout ?? opts.timeout ?? test.expectTimeout);
  if (isInline) {
    return matchAriaInline(this, target, input, timeout, childrenMode, ariaCallSite());
  }
  return matchAriaFile(this, target, input?.name, timeout, childrenMode);
}
