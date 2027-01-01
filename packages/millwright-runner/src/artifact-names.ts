import { createHash } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';

export function safeName(value: string) {
  return value.replace(/[^a-zA-Z0-9\u0080-\uFFFF-]+/g, '-');
}

export function shortTitle(value: string, limit = 100) {
  if (value.length <= limit) return value;
  const tag = createHash('sha1').update(value).digest('hex').slice(0, 5);
  const keep = limit - tag.length - 2;
  return `${value.slice(0, Math.floor(keep / 2))}-${tag}-${value.slice(-Math.ceil(keep / 2))}`;
}

export type SnapshotKind = 'snapshot' | 'screenshot' | 'aria';
export type SnapshotOption = { kind?: SnapshotKind };
export const extensions = { snapshot: '.txt', screenshot: '.png', aria: '.aria.yml' };

export function snapshotArgs(args: (string | SnapshotOption)[]) {
  const last = args.at(-1);
  const options = last && typeof last === 'object' ? last : undefined;
  const kind = options?.kind ?? 'snapshot';
  if (kind !== 'snapshot' && kind !== 'screenshot' && kind !== 'aria')
    throw Error(`testInfo.snapshotPath: unknown kind "${kind}", must be one of "snapshot", "screenshot" or "aria"`);
  const parts = options ? args.slice(0, -1) : args;
  if (!parts.every(p => typeof p === 'string')) throw Error('Invalid snapshot path');
  return { kind, name: parts.length > 1 ? parts : parts[0] };
}

function segmentedName(parts: string[]) {
  const path = join(...parts);
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..'))
    throw Error('Invalid snapshot path');
  return join(dirname(path), basename(path));
}

function namedSnapshot(kind: SnapshotKind, name: string | string[]) {
  const path = Array.isArray(name) ? segmentedName(name) : name;
  const ext = kind === 'aria' && path.endsWith('.aria.yml') ? '.aria.yml' : extname(path);
  const base = path.slice(0, path.length - ext.length);
  if (Array.isArray(name)) return { arg: base, ext, output: path };
  const short = shortTitle(path, 60);
  return { arg: safeName(base), ext, output: safeName(short.slice(0, short.length - ext.length)) + ext };
}

export function addSuffix(filePath: string, suffix: string) {
  const ext = extname(filePath);
  return filePath.slice(0, filePath.length - ext.length) + suffix + ext;
}

export class SnapshotNames {
  private anonymous = 0;
  private counts = new Map<string, number>();

  resolve(kind: SnapshotKind, title: string, name: string | string[] | undefined, consume: boolean, extension: string) {
    if (!name) {
      const numbered = `${title} ${this.anonymous + 1}`;
      if (consume) this.anonymous++;
      return {
        arg: safeName(shortTitle(numbered)),
        ext: extension,
        relativeOutput: safeName(shortTitle(numbered, 60)) + extension,
      };
    }
    const { arg, ext, output } = namedSnapshot(kind, name);
    const index = this.counts.get(output) ?? 0;
    if (consume) this.counts.set(output, index + 1);
    const relativeOutput = index ? addSuffix(output, `-${index}`) : output;
    return { arg, ext, relativeOutput };
  }
}
