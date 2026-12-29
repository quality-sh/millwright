import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders as Headers } from 'node:http';
import { parseCacheControl } from './cachePolicy.js';
import type { OriginRoute, SyntheticOriginRouter } from './syntheticOriginRouter.js';

export interface ScriptMetadata {
  loader: boolean;
  classic: URL | null;
  moduleUrl: URL | null;
}

interface ScriptEntry extends ScriptMetadata {
  expiresAt: number;
}

export const HASHED_MODULE = /^\/assets\/[\w.-]+-[\w-]{8,}\.js$/;
export const HASHED_CLASSIC = /^\/public\/build\/[\w-]+\.[a-f0-9]{20}\.js$/;

let manifest: Map<string, string> | undefined;

export function pinnedDigest(url: URL) {
  const file = process.env.MILLWRIGHT_PACK_MANIFEST;
  if (
    !file ||
    url.origin !== process.env.MILLWRIGHT_PACK_MANIFEST_ORIGIN ||
    url.search ||
    !HASHED_CLASSIC.test(url.pathname)
  ) {
    return;
  }
  if (!manifest) {
    manifest = new Map();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = /^([a-f0-9]{64}) {2}(public\/build\/\S+)$/.exec(line);
      if (match) {
        manifest.set('/' + match[2], match[1]);
      }
    }
  }
  return manifest.get(url.pathname);
}

const LOCAL_SCRIPT: ScriptMetadata = { loader: false, classic: null, moduleUrl: null };
const ORIGIN_SENSITIVE_MODULE = /\b(?:Worker\b|SharedWorker\b|import\s*(?:\.\s*meta\b|\/[/*]|\.\s*\/))/;
const ORIGIN_SENSITIVE_CLASSIC = /\b(?:Worker|SharedWorker|currentScript)\b|\bimport\s*[.(/]/;

// @provenance rule: rule_mw_packed_modules
function shareableModule(url: URL, request: Headers, body: Buffer): boolean {
  if (request.cookie || request.authorization || !HASHED_MODULE.test(url.pathname)) {
    return false;
  }
  if (!ORIGIN_SENSITIVE_MODULE.test(body.toString('utf8'))) {
    return true;
  }
  const reviewed = process.env.MILLWRIGHT_PACK_REVIEWED_SHA256;
  return Boolean(reviewed) && createHash('sha256').update(body).digest('hex') === reviewed;
}

function classifyClassic(url: URL, request: Headers, body: Buffer): ScriptMetadata {
  if (!HASHED_CLASSIC.test(url.pathname)) {
    return LOCAL_SCRIPT;
  }
  if (request.cookie && !pinnedDigest(url)) {
    return LOCAL_SCRIPT;
  }
  const loaderDigest = process.env.MILLWRIGHT_PACK_LOADER_SHA256;
  if (loaderDigest && createHash('sha256').update(body).digest('hex') === loaderDigest) {
    return { loader: true, classic: null, moduleUrl: null };
  }
  if (ORIGIN_SENSITIVE_CLASSIC.test(body.toString('utf8'))) {
    return LOCAL_SCRIPT;
  }
  return { loader: false, classic: url, moduleUrl: null };
}

function isPlainScript(response: Headers) {
  return (
    !response['content-encoding'] &&
    !response['cross-origin-resource-policy'] &&
    /^(?:application|text)\/javascript(?:;|$)/i.test(response['content-type'] ?? '')
  );
}

export function classifyScript(url: string, request: Headers, response: Headers, body: Buffer): ScriptMetadata {
  if (request['sec-fetch-dest'] !== 'script' || process.env.MILLWRIGHT_PACK_V8CC !== '1') {
    return LOCAL_SCRIPT;
  }
  if (!isPlainScript(response)) {
    return LOCAL_SCRIPT;
  }
  const directives = parseCacheControl(response['cache-control']);
  if (!directives.has('public')) {
    return LOCAL_SCRIPT;
  }
  const parsed = new URL(url);
  if (parsed.search) {
    return LOCAL_SCRIPT;
  }
  const mode = request['sec-fetch-mode'];
  if (mode === 'no-cors' && process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1') {
    return classifyClassic(parsed, request, body);
  }
  if (mode === 'cors' && directives.has('immutable') && shareableModule(parsed, request, body)) {
    return { loader: false, classic: null, moduleUrl: parsed };
  }
  return LOCAL_SCRIPT;
}

export class PackedScripts {
  private readonly aliases = new Map<string, OriginRoute>();

  constructor(
    private readonly router: SyntheticOriginRouter,
    private readonly entries: ReadonlyMap<string, ScriptEntry>,
  ) {}

  owns(route: OriginRoute) {
    return this.aliases.get(route.realOrigin)?.syntheticHost === route.syntheticHost;
  }

  clear() {
    for (const route of this.aliases.values()) {
      this.router.unregister(route.syntheticHost);
    }
    this.aliases.clear();
  }

  rewriteLoader(loader: Buffer, syn: OriginRoute) {
    const paths = [...this.paths(syn, 'classic')];
    const origin = this.assetOrigin(syn);
    return Buffer.from(
      loader
        .toString('utf8')
        .replace(
          'd.src=a',
          () =>
            `d.src=(${JSON.stringify(paths)}.includes("/"+a.replace(/^\\//,""))?${JSON.stringify(origin + '/')}+a.replace(/^\\//,""):a)`,
        ),
    );
  }

  rewriteDocument(body: Buffer, syn: OriginRoute) {
    const html = body.toString('utf8');
    if (
      process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' &&
      html.includes('public/build/') &&
      !/content-security-policy|<base\b(?! href="\/")/i.test(html)
    ) {
      const paths = this.paths(syn, 'classic');
      if (paths.size) {
        const mapped = html.replace(
          /(<script\s+(?:nonce="[^"]*"\s+)?src=")\/?(public\/build\/[\w.-]+\.js)"(?=\s*(?:type="text\/javascript"\s*)?(?:defer\s*)?>)/g,
          (tag, prefix: string, path: string) =>
            paths.has('/' + path) ? `${prefix}${this.assetOrigin(syn)}/${path}"` : tag,
        );
        if (mapped !== html) {
          return Buffer.from(mapped);
        }
      }
    }
    if (
      !html.includes('<head>') ||
      !html.includes('<script type="module" crossorigin src="/assets/') ||
      /<base\b|importmap|content-security-policy/i.test(html)
    ) {
      return body;
    }
    const paths = this.paths(syn, 'moduleUrl');
    if (!paths.size) {
      return body;
    }
    const origin = this.assetOrigin(syn);
    const imports: Record<string, string> = { [`${origin}/`]: '/' };
    for (const path of paths) {
      imports[path] = origin + path;
      imports[origin + path] = origin + path;
    }
    const mapped = html.replace(
      /(<(?:script type="module" crossorigin src|link rel="modulepreload" crossorigin href)=")(\/assets\/[\w.-]+\.js)(">)/g,
      (_, start: string, path: string, end: string) => start + (imports[path] || path) + end,
    );
    return Buffer.from(
      mapped.replace('<head>', `<head><script type="importmap">${JSON.stringify({ imports })}</script>`),
    );
  }

  private paths(syn: OriginRoute, kind: 'classic' | 'moduleUrl') {
    const paths = new Set<string>();
    const now = Date.now();
    for (const entry of this.entries.values()) {
      const url = entry[kind];
      if (url?.origin === syn.realOrigin && entry.expiresAt > now) {
        paths.add(url.pathname);
      }
    }
    return paths;
  }

  private assetOrigin(syn: OriginRoute) {
    const existing = this.aliases.get(syn.realOrigin);
    if (existing) {
      return existing.syntheticOrigin;
    }
    const host = `assets-${randomUUID()}.localhost`;
    const route = this.router.register(host, syn.realOrigin);
    if (!route) {
      throw new Error('Missing packed asset origin');
    }
    this.aliases.set(syn.realOrigin, route);
    return route.syntheticOrigin;
  }
}
