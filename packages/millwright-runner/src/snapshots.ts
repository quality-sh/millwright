import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { errors, type Locator, type Page } from 'playwright-core';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { addSuffix } from './artifact-names.ts';
import { info } from './dsl.ts';

export type UpdateSnapshots = 'all' | 'changed' | 'missing' | 'none';
export type SnapshotComparatorOptions = {
  threshold?: number;
  maxDiffPixels?: number;
  maxDiffPixelRatio?: number;
  _comparator?: string;
};
export type ScreenshotConfigOptions = SnapshotComparatorOptions & {
  animations?: 'allow' | 'disabled';
  caret?: 'hide' | 'initial';
  scale?: 'css' | 'device';
  stylePath?: string | string[];
  pathTemplate?: string;
  timeout?: number;
};
export type ScreenshotOptions = ScreenshotConfigOptions &
  NonNullable<Parameters<Page['screenshot']>[0]> & {
    name?: string | string[];
    signal?: AbortSignal;
  };
export type Matcher = { isNot: boolean; promise?: string };
type SnapshotName = string | string[];
type ImageData = { width: number; height: number; data: Uint8Array };
type CompareResult = { diff?: Buffer; errorMessage: string } | null;
type ScreencastOverlay = { screencast?: { hideOverlays?: () => Promise<void>; showOverlays?: () => Promise<void> } };

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const RESET = '\x1b[39m';
const RESET_DIM = '\x1b[22m';

function ignored(matcher: Matcher) {
  return { pass: !matcher.isNot, message: () => '' };
}

export function writeAtomicSync(file: string, data: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.mw-${randomUUID()}`);
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function mimeTypeForPath(file: string): string {
  const ext = extname(file).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.html': 'text/html',
    '.css': 'text/css',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.yml': 'text/yaml',
    '.yaml': 'text/yaml',
  };
  return map[ext] ?? 'application/octet-stream';
}

function snapshotExtension(value: string | Buffer): string {
  if (typeof value === 'string') return '.txt';
  if (value.length >= 8 && value.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
  if (value.length >= 3 && value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff) return '.jpg';
  if (value.length >= 12 && value.toString('ascii', 0, 4) === 'RIFF' && value.toString('ascii', 8, 12) === 'WEBP')
    return '.webp';
  return '.dat';
}

function lcsOps(a: string[], b: string[]) {
  const m = a.length;
  const n = b.length;
  if (m * n > 250000) {
    return [
      ...a.map(line => ({ op: '-' as const, line })),
      ...b.map(line => ({ op: '+' as const, line })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: { op: ' ' | '-' | '+'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ op: ' ', line: a[i++] });
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: '-', line: a[i++] });
    } else {
      ops.push({ op: '+', line: b[j++] });
    }
  }
  while (i < m) ops.push({ op: '-', line: a[i++] });
  while (j < n) ops.push({ op: '+', line: b[j++] });
  return ops;
}

function colorLine(op: ' ' | '-' | '+', line: string) {
  if (op === '-') return `${GREEN}-${line}${RESET}`;
  if (op === '+') return `${RED}+${line}${RESET}`;
  return ` ${line}`;
}

function formatPatch(expected: string, actual: string): string {
  const a = expected.endsWith('\n') ? expected.slice(0, -1).split('\n') : expected.split('\n');
  const b = actual.endsWith('\n') ? actual.slice(0, -1).split('\n') : actual.split('\n');
  const ops = lcsOps(a, b);
  const changed = ops.map((item, idx) => (item.op === ' ' ? -1 : idx)).filter(idx => idx >= 0);
  if (!changed.length) return '';
  const out: string[] = [];
  let index = 0;
  while (index < changed.length) {
    const start = Math.max(0, changed[index] - 5);
    let end = Math.min(ops.length, changed[index] + 6);
    while (index + 1 < changed.length && changed[index + 1] - 5 <= end) {
      index++;
      end = Math.min(ops.length, changed[index] + 6);
    }
    out.push(`${DIM}@@ -${start + 1} +${start + 1} @@${RESET_DIM}`);
    for (let k = start; k < end; k++) out.push(colorLine(ops[k].op, ops[k].line));
    index++;
  }
  return out.join('\n');
}

function compareText(actual: Buffer | string, expectedBuffer: Buffer): CompareResult {
  if (typeof actual !== 'string') return { errorMessage: 'Actual result should be a string' };
  const expected = expectedBuffer.toString('utf8');
  if (expected === actual) return null;
  return { errorMessage: formatPatch(expected, actual) };
}

function compareBuffersOrStrings(actual: Buffer | string, expected: Buffer): CompareResult {
  if (typeof actual === 'string') return compareText(actual, expected);
  if (!Buffer.isBuffer(actual)) return { errorMessage: 'Actual result should be a Buffer or a string.' };
  return Buffer.compare(actual, expected) ? { errorMessage: 'Buffers differ' } : null;
}

function validateImageHeader(buffer: Buffer, mimeType: string) {
  if (mimeType === 'image/png') {
    const ok = buffer.length >= 8 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    if (!ok) throw Error('Could not decode expected image as PNG.');
  } else if (mimeType === 'image/jpeg') {
    const ok = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
    if (!ok) throw Error('Could not decode expected image as JPEG.');
  } else if (mimeType === 'image/webp') {
    const ok = buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    if (!ok) throw Error('Could not decode expected image as WEBP.');
  }
}

function padImage(img: ImageData, width: number, height: number): ImageData {
  if (img.width === width && img.height === height) return img;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < img.height; y++) {
    const src = y * img.width * 4;
    data.set(img.data.subarray(src, src + img.width * 4), y * width * 4);
  }
  return { width, height, data };
}

function maxDiffBudget(expected: ImageData, options: SnapshotComparatorOptions): number {
  const byPixels = options.maxDiffPixels;
  const byRatio = options.maxDiffPixelRatio !== undefined ? expected.width * expected.height * options.maxDiffPixelRatio : undefined;
  if (byPixels !== undefined && byRatio !== undefined) return Math.min(byPixels, byRatio);
  return byPixels ?? byRatio ?? 0;
}

function comparePng(actualBuffer: Buffer | string, expectedBuffer: Buffer, options: SnapshotComparatorOptions): CompareResult {
  if (!Buffer.isBuffer(actualBuffer)) return { errorMessage: 'Actual result should be a Buffer.' };
  validateImageHeader(expectedBuffer, 'image/png');
  const comparator = options._comparator ?? 'pixelmatch';
  if (comparator !== 'pixelmatch') throw Error(`Configuration specifies unknown comparator "${comparator}"`);
  let actual: ImageData = PNG.sync.read(actualBuffer);
  let expected: ImageData = PNG.sync.read(expectedBuffer);
  const width = Math.max(expected.width, actual.width);
  const height = Math.max(expected.height, actual.height);
  let sizeError = '';
  if (expected.width !== actual.width || expected.height !== actual.height) {
    sizeError = `Expected an image ${expected.width}px by ${expected.height}px, received ${actual.width}px by ${actual.height}px. `;
    actual = padImage(actual, width, height);
    expected = padImage(expected, width, height);
  }
  const diff = new PNG({ width, height });
  const count = pixelmatch(expected.data, actual.data, diff.data, width, height, {
    threshold: options.threshold ?? 0.2,
    checkerboard: false,
  });
  const ratio = Math.ceil((count / (expected.width * expected.height)) * 100) / 100;
  const pixelError = count > maxDiffBudget(expected, options)
    ? `${count} pixels (ratio ${ratio.toFixed(2)} of all image pixels) are different.`
    : '';
  if (pixelError || sizeError) return { errorMessage: sizeError + pixelError, diff: PNG.sync.write(diff) };
  return null;
}

function compareByMime(mimeType: string, actual: Buffer | string, expected: Buffer, options: SnapshotComparatorOptions): CompareResult {
  if (mimeType === 'image/png') return comparePng(actual, expected, options);
  if (mimeType === 'image/jpeg' || mimeType === 'image/webp') {
    if (!Buffer.isBuffer(actual)) return { errorMessage: 'Actual result should be a Buffer.' };
    validateImageHeader(expected, mimeType);
    return Buffer.compare(actual, expected) ? { errorMessage: 'Buffers differ' } : null;
  }
  if (mimeType === 'text/plain') return compareText(actual, expected);
  return compareBuffersOrStrings(actual, expected);
}

function indent(text: string) {
  return text.replace(/^(?=.+$)/gm, '  ');
}

function matcherHeader(matcherName: string, receiver: string, timeout?: number, timedOut?: boolean) {
  const base = `expect(${receiver}).${matcherName}(expected)`;
  if (!timedOut) return `${base} failed\n\n`;
  return `${base} failed\n\nTimeout ${timeout}ms exceeded.\n`;
}

function snapshotPaths(kind: 'snapshot' | 'screenshot', name: SnapshotName | undefined, extension?: string) {
  const test = info();
  const { path: expectedPath, relativeOutput } = test.resolveSnapshot(kind, name, true, extension);
  const baseOutput = test.outputPath(relativeOutput);
  return {
    name: Array.isArray(name) ? name.join(sep) : name || '',
    attachmentBase: relativeOutput,
    expectedPath,
    legacyExpectedPath: addSuffix(baseOutput, '-expected'),
    previousPath: addSuffix(baseOutput, '-previous'),
    actualPath: addSuffix(baseOutput, '-actual'),
    diffPath: addSuffix(baseOutput, '-diff'),
    mimeType: mimeTypeForPath(expectedPath),
    updateSnapshots: test.config.updateSnapshots,
  };
}

type ResolvedPaths = ReturnType<typeof snapshotPaths>;

function handleMissingNegated(paths: ResolvedPaths) {
  const writing = paths.updateSnapshots !== 'none';
  const suffix = writing ? `, matchers using ".not" won't write them automatically.` : '.';
  return { pass: true, message: () => `A snapshot doesn't exist at ${paths.expectedPath}${suffix}` };
}

function handleMatchingNegated(kind: 'Snapshot' | 'Screenshot') {
  return {
    pass: true,
    message: () => `${RED}${kind} comparison failed:${RESET}\n\n  Expected result should be different from the actual one.`,
  };
}

function handleMissing(paths: ResolvedPaths, actual: string | Buffer) {
  const test = info();
  const writing = paths.updateSnapshots !== 'none';
  if (writing) {
    writeAtomicSync(paths.expectedPath, actual);
    test.addAttachment({ name: addSuffix(paths.attachmentBase, '-expected'), contentType: paths.mimeType, path: paths.expectedPath });
  }
  writeAtomicSync(paths.actualPath, actual);
  test.addAttachment({ name: addSuffix(paths.attachmentBase, '-actual'), contentType: paths.mimeType, path: paths.actualPath });
  const message = `A snapshot doesn't exist at ${paths.expectedPath}${writing ? ', writing actual.' : '.'}`;
  if (paths.updateSnapshots === 'all' || paths.updateSnapshots === 'changed') {
    console.log(message);
    return { pass: true, message: () => message };
  }
  if (paths.updateSnapshots === 'missing') {
    test.noRetry = true;
    const error = new Error(message);
    Error.captureStackTrace(error, matchSnapshot);
    test.record(error);
    return { pass: true, message: () => '' };
  }
  return { pass: false, message: () => message };
}

function handleDifferent(
  paths: ResolvedPaths,
  header: string,
  diffError: string,
  files: { actual?: string | Buffer; expected?: string | Buffer; previous?: Buffer; diff?: Buffer },
) {
  const test = info();
  const output = [`${header}${indent(diffError)}`];
  if (paths.name) output.push('', `  Snapshot: ${paths.name}`);
  if (files.expected !== undefined) {
    writeAtomicSync(paths.legacyExpectedPath, files.expected);
    test.addAttachment({ name: addSuffix(paths.attachmentBase, '-expected'), contentType: paths.mimeType, path: paths.expectedPath });
  }
  if (files.previous !== undefined) {
    writeAtomicSync(paths.previousPath, files.previous);
    test.addAttachment({ name: addSuffix(paths.attachmentBase, '-previous'), contentType: paths.mimeType, path: paths.previousPath });
  }
  if (files.actual !== undefined) {
    writeAtomicSync(paths.actualPath, files.actual);
    test.addAttachment({ name: addSuffix(paths.attachmentBase, '-actual'), contentType: paths.mimeType, path: paths.actualPath });
  }
  if (files.diff !== undefined) {
    writeAtomicSync(paths.diffPath, files.diff);
    test.addAttachment({ name: addSuffix(paths.attachmentBase, '-diff'), contentType: paths.mimeType, path: paths.diffPath });
  }
  output.push('');
  return { pass: false, message: () => output.join('\n') };
}

function unpackSnapshotArgs(
  input: SnapshotName | ({ name?: SnapshotName } & SnapshotComparatorOptions) | undefined,
  extra?: SnapshotComparatorOptions,
) {
  if (typeof input === 'string' || Array.isArray(input)) {
    return { name: input, options: { ...extra } };
  }
  const { name, ...rest } = input ?? {};
  return { name, options: rest };
}

function unpackScreenshotArgs(input: SnapshotName | ScreenshotOptions, extra: ScreenshotOptions) {
  if (typeof input === 'string' || Array.isArray(input)) {
    return { name: input, options: { ...extra } };
  }
  const { name, ...rest } = input;
  return { name, options: rest };
}

export function matchSnapshot(
  this: Matcher,
  received: string | Buffer,
  input?: SnapshotName | ({ name?: SnapshotName } & SnapshotComparatorOptions),
  extra?: SnapshotComparatorOptions,
) {
  if (received instanceof Promise)
    throw Error('An unresolved Promise was passed to toMatchSnapshot(), make sure to resolve it by adding await to it.');
  if (info().project.ignoreSnapshots) return ignored(this);
  const { name, options } = unpackSnapshotArgs(input, extra);
  const merged: SnapshotComparatorOptions = { ...info().project.toMatchSnapshot, ...options };
  const paths = snapshotPaths('snapshot', name, snapshotExtension(received));
  if (this.isNot) {
    if (!existsSync(paths.expectedPath)) return handleMissingNegated(paths);
    const diff = compareByMime(paths.mimeType, received, readFileSync(paths.expectedPath), merged);
    return diff ? { pass: false, message: () => '' } : handleMatchingNegated('Snapshot');
  }
  if (!existsSync(paths.expectedPath)) return handleMissing(paths, received);
  const expected = readFileSync(paths.expectedPath);
  if (paths.updateSnapshots === 'all') {
    if (!compareBuffersOrStrings(received, expected)) return { pass: true, message: () => '' };
    writeAtomicSync(paths.expectedPath, received);
    console.log(`${paths.expectedPath} is not the same, writing actual.`);
    return { pass: true, message: () => `${paths.expectedPath} running with --update-snapshots, writing actual.` };
  }
  const result = compareByMime(paths.mimeType, received, expected, merged);
  if (!result) return { pass: true, message: () => '' };
  if (paths.updateSnapshots === 'changed') {
    writeAtomicSync(paths.expectedPath, received);
    console.log(`${paths.expectedPath} does not match, writing actual.`);
    return { pass: true, message: () => `${paths.expectedPath} running with --update-snapshots, writing actual.` };
  }
  const header = matcherHeader('toMatchSnapshot', typeof received === 'string' ? 'string' : 'Buffer');
  return handleDifferent(paths, header, result.errorMessage, { actual: received, expected, diff: result.diff });
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason.message;
  return String(reason ?? 'aborted');
}

async function loadStyles(stylePath?: string | string[], configDir?: string): Promise<string | undefined> {
  if (!stylePath) return;
  const list = Array.isArray(stylePath) ? stylePath : [stylePath];
  const texts = await Promise.all(
    list.map(async file => {
      const target = configDir && !existsSync(file) ? resolve(configDir, file) : file;
      return (await readFile(target, 'utf8')).trim();
    }),
  );
  return texts.join('\n').trim() || undefined;
}

function overlayTarget(target: Page | Locator): ScreencastOverlay | undefined {
  const page: object = 'page' in target && typeof target.page === 'function' ? target.page() : target;
  if (!('screencast' in page)) return;
  const screencast: unknown = Reflect.get(page, 'screencast');
  if (!screencast || typeof screencast !== 'object') return;
  const hide = Reflect.get(screencast, 'hideOverlays');
  const show = Reflect.get(screencast, 'showOverlays');
  return {
    screencast: {
      hideOverlays: typeof hide === 'function' ? () => Promise.resolve(Reflect.apply(hide, screencast, [])) : undefined,
      showOverlays: typeof show === 'function' ? () => Promise.resolve(Reflect.apply(show, screencast, [])) : undefined,
    },
  };
}

function receiverName(target: Page | Locator): string {
  return 'page' in target && typeof target.page === 'function' ? 'locator' : 'page';
}

type CaptureOutcome = {
  matched: boolean;
  actual?: Buffer;
  previous?: Buffer;
  diff?: Buffer;
  errorMessage?: string;
  timedOut?: boolean;
  aborted?: string;
};

type PollState = {
  target: Page | Locator;
  captureOpts: Parameters<Page['screenshot']>[0];
  expected: Buffer | undefined;
  mimeType: string;
  options: SnapshotComparatorOptions;
  negative: boolean;
  end: number;
  signal?: AbortSignal;
};

async function waitStep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  try {
    await delay(Math.max(1, ms), undefined, signal ? { signal } : undefined);
    return true;
  } catch {
    return false;
  }
}

function timeoutOutcome(actual: Buffer | undefined, previous: Buffer | undefined, diff: CompareResult, fallback?: string): CaptureOutcome {
  return {
    matched: false,
    actual,
    previous,
    diff: diff?.diff,
    errorMessage: fallback ?? diff?.errorMessage ?? 'Failed to take two consecutive stable screenshots.',
    timedOut: true,
  };
}

function evaluateFrame(
  state: PollState,
  actual: Buffer,
  previous: Buffer | undefined,
): { done: boolean; diff: CompareResult } {
  if (!previous) return { done: false, diff: null };
  const stability = compareByMime(state.mimeType, actual, previous, state.options);
  if (stability) return { done: false, diff: stability };
  if (!state.expected) return { done: true, diff: null };
  const comparison = compareByMime(state.mimeType, actual, state.expected, state.options);
  return { done: Boolean(comparison) === state.negative, diff: comparison };
}

async function takeFrame(state: PollState, remaining: number): Promise<{ frame?: Buffer; abort?: string; timeoutMsg?: string }> {
  try {
    return { frame: Buffer.from(await state.target.screenshot({ ...state.captureOpts, timeout: Math.max(1, remaining) })) };
  } catch (error) {
    if (state.signal?.aborted) return { abort: abortReason(state.signal) };
    if (error instanceof errors.TimeoutError && performance.now() >= state.end) return { timeoutMsg: error.message };
    throw error;
  }
}

function abortOutcome(actual: Buffer | undefined, previous: Buffer | undefined, diff: CompareResult, reason: string): CaptureOutcome {
  return { matched: false, actual, previous, diff: diff?.diff, aborted: reason };
}

async function captureUntilStable(state: PollState): Promise<CaptureOutcome> {
  const intervals = [0, 100, 250, 500];
  let i = 0;
  let previous: Buffer | undefined;
  let actual: Buffer | undefined;
  let lastDiff: CompareResult = null;
  while (true) {
    if (state.signal?.aborted) return abortOutcome(actual, previous, lastDiff, abortReason(state.signal));
    const remaining = Math.ceil(state.end - performance.now());
    if (actual && remaining <= 0) return timeoutOutcome(actual, previous, lastDiff);
    previous = actual;
    const shot = await takeFrame(state, remaining);
    if (shot.abort) return abortOutcome(actual, previous, lastDiff, shot.abort);
    if (shot.timeoutMsg) return timeoutOutcome(actual, previous, lastDiff, shot.timeoutMsg);
    actual = shot.frame;
    const stepResult = evaluateFrame(state, actual!, previous);
    if (stepResult.done) return { matched: true, actual };
    lastDiff = stepResult.diff;
    const left = Math.ceil(state.end - performance.now());
    if (left <= 0) return timeoutOutcome(actual, previous, lastDiff);
    const interval = intervals[Math.min(i++, intervals.length - 1)];
    if (!(await waitStep(Math.min(left, interval), state.signal))) {
      return abortOutcome(actual, previous, lastDiff, abortReason(state.signal!));
    }
  }
}

function screenshotType(mimeType: string): 'png' | 'jpeg' {
  return mimeType === 'image/jpeg' ? 'jpeg' : 'png';
}

function writeRegenerated(paths: ResolvedPaths, actual: Buffer) {
  writeAtomicSync(paths.expectedPath, actual);
  writeAtomicSync(paths.actualPath, actual);
  console.log(`${paths.expectedPath} is re-generated, writing actual.`);
  return { pass: true, message: () => `${paths.expectedPath} running with --update-snapshots, writing actual.` };
}

function formatScreenshotFailure(
  paths: ResolvedPaths,
  target: Page | Locator,
  outcome: CaptureOutcome,
  timeout: number,
  expected: Buffer | undefined,
  extraHeader = '',
) {
  const header = outcome.aborted
    ? `${matcherHeader('toHaveScreenshot', receiverName(target))}  operation was aborted: ${outcome.aborted}\n`
    : `${matcherHeader('toHaveScreenshot', receiverName(target), timeout, outcome.timedOut)}${extraHeader}`;
  const callLog = [
    'Call log:',
    `  - Expect "toHaveScreenshot" with timeout ${timeout}ms`,
    '  - verifying given screenshot expectation',
  ].join('\n');
  const detail = outcome.errorMessage ? `${outcome.errorMessage}\n\n${callLog}` : callLog;
  return handleDifferent(paths, header, detail, {
    actual: outcome.actual,
    expected,
    previous: expected ? undefined : outcome.previous,
    diff: outcome.diff,
  });
}

type ScreenshotContext = {
  target: Page | Locator;
  paths: ResolvedPaths;
  captureOpts: Parameters<Page['screenshot']>[0];
  comparatorOpts: SnapshotComparatorOptions;
  timeout: number;
  signal?: AbortSignal;
};

function makePollState(ctx: ScreenshotContext, expected: Buffer | undefined, negative: boolean): PollState {
  return {
    target: ctx.target,
    captureOpts: ctx.captureOpts,
    expected,
    mimeType: ctx.paths.mimeType,
    options: ctx.comparatorOpts,
    negative,
    end: performance.now() + ctx.timeout,
    signal: ctx.signal,
  };
}

async function checkNegatedScreenshot(ctx: ScreenshotContext) {
  if (!existsSync(ctx.paths.expectedPath)) return handleMissingNegated(ctx.paths);
  const expected = readFileSync(ctx.paths.expectedPath);
  validateImageHeader(expected, ctx.paths.mimeType);
  const outcome = await captureUntilStable(makePollState(ctx, expected, true));
  if (outcome.aborted) return formatScreenshotFailure(ctx.paths, ctx.target, outcome, ctx.timeout, expected);
  return outcome.matched ? { pass: false, message: () => '' } : handleMatchingNegated('Screenshot');
}

async function checkMissingScreenshot(ctx: ScreenshotContext) {
  const outcome = await captureUntilStable(makePollState(ctx, undefined, false));
  if (!outcome.matched || !outcome.actual) {
    return formatScreenshotFailure(ctx.paths, ctx.target, outcome, ctx.timeout, undefined);
  }
  return handleMissing(ctx.paths, outcome.actual);
}

function validateExpectedForUpdate(ctx: ScreenshotContext, expected: Buffer, updating: boolean) {
  try {
    validateImageHeader(expected, ctx.paths.mimeType);
    return undefined;
  } catch (error) {
    if (!updating) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    return formatScreenshotFailure(ctx.paths, ctx.target, { matched: false, errorMessage: msg }, ctx.timeout, expected, '  Failed to re-generate expected.\n');
  }
}

async function checkExistingScreenshot(ctx: ScreenshotContext) {
  const expected = readFileSync(ctx.paths.expectedPath);
  const mode = ctx.paths.updateSnapshots;
  const updating = mode === 'changed' || mode === 'all';
  const invalid = validateExpectedForUpdate(ctx, expected, updating);
  if (invalid) return invalid;
  const targetExpected = mode === 'all' ? undefined : expected;
  const outcome = await captureUntilStable(makePollState(ctx, targetExpected, false));
  if (outcome.matched) {
    return mode === 'all' && outcome.actual && Buffer.compare(outcome.actual, expected)
      ? writeRegenerated(ctx.paths, outcome.actual)
      : { pass: true, message: () => '' };
  }
  if (updating && outcome.actual && !outcome.aborted) return writeRegenerated(ctx.paths, outcome.actual);
  return formatScreenshotFailure(ctx.paths, ctx.target, outcome, ctx.timeout, targetExpected, updating ? '  Failed to re-generate expected.\n' : '');
}

function validateScreenshotTarget(target: unknown) {
  if (!target || typeof target !== 'object' || !('screenshot' in target) || typeof target.screenshot !== 'function') {
    throw Error('toHaveScreenshot can be only used with Page or Locator objects');
  }
}

function validateScreenshotExtension(name: SnapshotName | undefined, expectedPath: string) {
  const ext = extname(expectedPath).toLowerCase();
  if (ext !== '.png' && ext !== '.webp') {
    const label = Array.isArray(name) ? name.join(sep) : name ?? expectedPath;
    throw Error(`Screenshot name "${label}" must have a '.png' or '.webp' extension`);
  }
}

export function screenshotStepName(args: unknown[]): string {
  const first = args[0];
  let name: SnapshotName | undefined;
  if (typeof first === 'string' || Array.isArray(first)) {
    name = first;
  } else if (first && typeof first === 'object' && 'name' in first) {
    const raw: unknown = Reflect.get(first, 'name');
    if (typeof raw === 'string' || Array.isArray(raw)) name = raw;
  }
  const resolved = info().resolveSnapshot('screenshot', name, false);
  return resolved.relativeOutput;
}

async function buildScreenshotContext(
  target: Page | Locator,
  input: SnapshotName | ScreenshotOptions,
  extra: ScreenshotOptions,
): Promise<ScreenshotContext> {
  validateScreenshotTarget(target);
  const { name, options } = unpackScreenshotArgs(input, extra);
  if (options.signal?.aborted) throw Error(`The assertion was aborted: ${abortReason(options.signal)}`);
  const merged: ScreenshotOptions = { animations: 'disabled', caret: 'hide', scale: 'css', ...info().project.toHaveScreenshot, ...options };
  const paths = snapshotPaths('screenshot', name);
  validateScreenshotExtension(name, paths.expectedPath);
  const { threshold, maxDiffPixels, maxDiffPixelRatio, _comparator, stylePath, pathTemplate: _pt, signal, timeout: optTimeout, ...rest } = merged;
  const style = await loadStyles(stylePath, info().config.configDir);
  return {
    target,
    paths,
    captureOpts: { ...rest, style, type: screenshotType(paths.mimeType) },
    comparatorOpts: { threshold, maxDiffPixels, maxDiffPixelRatio, _comparator },
    timeout: optTimeout ?? info().expectTimeout,
    signal,
  };
}

export async function haveScreenshot(
  this: Matcher,
  target: Page | Locator,
  input: SnapshotName | ScreenshotOptions = {},
  extra: ScreenshotOptions = {},
) {
  if (info().project.ignoreSnapshots) return ignored(this);
  const ctx = await buildScreenshotContext(target, input, extra);
  const overlay = overlayTarget(target);
  await overlay?.screencast?.hideOverlays?.();
  try {
    if (this.isNot) return await checkNegatedScreenshot(ctx);
    return existsSync(ctx.paths.expectedPath) ? await checkExistingScreenshot(ctx) : await checkMissingScreenshot(ctx);
  } finally {
    await overlay?.screencast?.showOverlays?.();
  }
}
