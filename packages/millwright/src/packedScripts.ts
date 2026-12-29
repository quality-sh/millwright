import type { IncomingHttpHeaders as Headers } from 'node:http';
import type { Route, SyntheticOriginRouter } from './syntheticOriginRouter.js';
import { parseCacheControl } from './cachePolicy.js';

type Origin = NonNullable<Route>;
interface ScriptEntry {
  expiresAt: number;
  classic: URL | null;
  moduleUrl: URL | null;
}

export const HASHED_MODULE = /^\/assets\/[\w.-]+-[\w-]{8,}\.js$/;
export const HASHED_CLASSIC = /^\/public\/build\/[\w-]+\.[a-f0-9]{20}\.js$/;

let manifest: Map<string, string> | undefined;

export function pinnedDigest(url: URL) {
  const file = process.env.MILLWRIGHT_PACK_MANIFEST;
  if (!file || url.origin !== process.env.MILLWRIGHT_PACK_MANIFEST_ORIGIN || url.search ||
      !HASHED_CLASSIC.test(url.pathname)) return;
  if (!manifest) {
    manifest = new Map();
    const fs: typeof import('node:fs') = require('node:fs');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = /^([a-f0-9]{64})  (public\/build\/\S+)$/.exec(line);
      if (match) manifest.set('/' + match[2], match[1]);
    }
  }
  return manifest.get(url.pathname);
}

// @provenance rule: rule_mw_packed_modules
function shareableModule(url: string, request: Headers, response: Headers, body: Buffer): URL | null {
  if (process.env.MILLWRIGHT_PACK_V8CC !== '1' || request.cookie || request.authorization ||
      request['sec-fetch-dest'] !== 'script' || request['sec-fetch-mode'] !== 'cors' ||
      response['content-encoding'] || response['cross-origin-resource-policy'] ||
      !/^(?:application|text)\/javascript(?:;|$)/i.test(String(response['content-type']))) return null;
  const cc = parseCacheControl(response['cache-control']);
  if (!cc.has('public') || !cc.has('immutable')) return null;
  const parsed = new URL(url);
  if (parsed.search || !HASHED_MODULE.test(parsed.pathname)) return null;
  if (!/\b(?:Worker\b|SharedWorker\b|import\s*(?:\.\s*meta\b|\/[/*]|\.\s*\/))/.test(body.toString('utf8')))
    return parsed;
  const reviewed = process.env.MILLWRIGHT_PACK_REVIEWED_SHA256;
  return reviewed && require('node:crypto').createHash('sha256').update(body).digest('hex') === reviewed ? parsed : null;
}

export function classifyScript(url: string, reqHeaders: Headers, resHeaders: Headers, body: Buffer) {
  const script = process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' && process.env.MILLWRIGHT_PACK_V8CC === '1' &&
    reqHeaders['sec-fetch-dest'] === 'script' && reqHeaders['sec-fetch-mode'] === 'no-cors' &&
    !resHeaders['content-encoding'] && !resHeaders['cross-origin-resource-policy'] &&
    parseCacheControl(resHeaders['cache-control']).has('public') &&
    /^(?:application|text)\/javascript(?:;|$)/i.test(String(resHeaders['content-type'])) ? new URL(url) : null;
  const classic = script && !script.search && HASHED_CLASSIC.test(script.pathname) &&
    (!reqHeaders.cookie || pinnedDigest(script)) ? script : null;
  const loader = !!classic && !!process.env.MILLWRIGHT_PACK_LOADER_SHA256 &&
    require('node:crypto').createHash('sha256').update(body).digest('hex') === process.env.MILLWRIGHT_PACK_LOADER_SHA256;
  return {
    loader,
    classic: classic && !loader && !/\b(?:Worker|SharedWorker|currentScript)\b|\bimport\s*[.(\/]/.test(body.toString('utf8')) ? classic : null,
    moduleUrl: shareableModule(url, reqHeaders, resHeaders, body),
  };
}

export class PackedScripts {
  private readonly aliases = new Map<string, Origin>();

  constructor(private readonly router: SyntheticOriginRouter, private readonly entries: ReadonlyMap<string, ScriptEntry>) {}

  owns(route: Origin) {
    return this.aliases.get(route.realOrigin)?.syntheticHost === route.syntheticHost;
  }

  clear() {
    for (const route of this.aliases.values()) this.router.unregister(route.syntheticHost);
    this.aliases.clear();
  }

  rewriteLoader(loader: Buffer, syn: Origin) {
    const paths = [...this.paths(syn, 'classic')];
    const origin = this.assetOrigin(syn);
    return Buffer.from(loader.toString('utf8').replace('d.src=a', () =>
      `d.src=(${JSON.stringify(paths)}.includes("/"+a.replace(/^\\//,""))?${JSON.stringify(origin + '/')}+a.replace(/^\\//,""):a)`));
  }

  rewriteDocument(body: Buffer, syn: Origin) {
    const html = body.toString('utf8');
    if (process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' && html.includes('public/build/') &&
        !/content-security-policy|<base\b(?! href="\/")/i.test(html)) {
      const paths = this.paths(syn, 'classic');
      if (paths.size) {
        const mapped = html.replace(/(<script\s+(?:nonce="[^"]*"\s+)?src=")\/?(public\/build\/[\w.-]+\.js)"(?=\s*(?:type="text\/javascript"\s*)?(?:defer\s*)?>)/g,
          (tag, prefix: string, path: string) => paths.has('/' + path) ? `${prefix}${this.assetOrigin(syn)}/${path}"` : tag);
        if (mapped !== html) return Buffer.from(mapped);
      }
    }
    if (!html.includes('<head>') || !html.includes('<script type="module" crossorigin src="/assets/') ||
        /<base\b|importmap|content-security-policy/i.test(html)) return body;
    const paths = this.paths(syn, 'moduleUrl');
    if (!paths.size) return body;
    const origin = this.assetOrigin(syn);
    const imports: Record<string, string> = { [`${origin}/`]: '/' };
    for (const path of paths) {
      imports[path] = origin + path;
      imports[origin + path] = origin + path;
    }
    const mapped = html.replace(/(<(?:script type="module" crossorigin src|link rel="modulepreload" crossorigin href)=")(\/assets\/[\w.-]+\.js)(">)/g,
      (_, start: string, path: string, end: string) => start + (imports[path] || path) + end);
    return Buffer.from(mapped.replace('<head>', `<head><script type="importmap">${JSON.stringify({ imports })}</script>`));
  }

  private paths(syn: Origin, kind: 'classic' | 'moduleUrl') {
    const paths = new Set<string>();
    const now = Date.now();
    for (const entry of this.entries.values()) {
      const url = entry[kind];
      if (url?.origin === syn.realOrigin && entry.expiresAt > now) paths.add(url.pathname);
    }
    return paths;
  }

  private assetOrigin(syn: Origin) {
    const existing = this.aliases.get(syn.realOrigin);
    if (existing) return existing.syntheticOrigin;
    const host = `assets-${require('node:crypto').randomUUID()}.localhost`;
    const route = this.router.register(host, syn.realOrigin);
    if (!route) throw new Error('Missing packed asset origin');
    this.aliases.set(syn.realOrigin, route);
    return route.syntheticOrigin;
  }
}
