import type { IncomingHttpHeaders as Headers } from 'node:http';

type HeaderValue = string | string[] | undefined;
type Directives = Map<string, string | true>;

export interface CachePolicy {
  ttlSeconds: number;
  publicOrImmutable: boolean;
  varyAcceptEncoding: boolean;
}

const DEFAULT_IMMUTABLE_TTL_SEC = 3600;
const ASSET_DESTINATIONS = new Set(['script', 'style', 'font', 'image', 'audio', 'video', 'track']);
const ASSET_PATH = /\.(?:m?js|css|woff2?|ttf|otf|png|jpe?g|webp|gif|ico|svg|avif)$/i;
const UNSUPPORTED_DIRECTIVES = ['no-store', 'private', 'no-cache', 'must-revalidate', 'proxy-revalidate'];

export function parseCacheControl(header: HeaderValue): Directives {
  const directives: Directives = new Map();
  if (typeof header !== 'string') {
    return directives;
  }
  for (const raw of header.split(',')) {
    const part = raw.trim();
    if (!part) {
      continue;
    }
    const separator = part.indexOf('=');
    if (separator === -1) {
      directives.set(part.toLowerCase(), true);
      continue;
    }
    const name = part.slice(0, separator).trim().toLowerCase();
    let value = part.slice(separator + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    directives.set(name, value);
  }
  return directives;
}

export function parseNonNegativeInt(value: string | true | undefined): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function isStaticAssetTarget(url: string, destination: HeaderValue): boolean {
  if (destination !== undefined) {
    return typeof destination === 'string' && ASSET_DESTINATIONS.has(destination);
  }
  const suffix = url.search(/[?#]/);
  return ASSET_PATH.test(suffix === -1 ? url : url.slice(0, suffix));
}

function hasCacheBypassHeaders(headers: Headers): boolean {
  if (headers.authorization || headers.range || headers['if-none-match'] || headers['if-modified-since']) {
    return true;
  }
  if (headers.pragma?.toLowerCase().includes('no-cache')) {
    return true;
  }
  if (!headers['cache-control']) {
    return false;
  }
  const directives = parseCacheControl(headers['cache-control']);
  return (
    directives.has('no-store') ||
    directives.has('no-cache') ||
    parseNonNegativeInt(directives.get('max-age')) === 0
  );
}

// @provenance rule: rule_mw_proxy_static_assets
export function isEligibleRequest(
  method: string | undefined,
  url: string,
  headers: Headers,
  secure = false,
): boolean {
  const scheme = secure ? 'https://' : 'http://';
  return (
    method === 'GET' &&
    url.startsWith(scheme) &&
    isStaticAssetTarget(url, headers['sec-fetch-dest']) &&
    !hasCacheBypassHeaders(headers)
  );
}

function resolveSharedTtlSeconds(directives: Directives): number | null {
  for (const name of UNSUPPORTED_DIRECTIVES) {
    if (directives.has(name)) {
      return null;
    }
  }
  const lifetime = directives.get('s-maxage') ?? directives.get('max-age');
  if (lifetime === undefined) {
    return directives.has('immutable') ? DEFAULT_IMMUTABLE_TTL_SEC : null;
  }
  const seconds = parseNonNegativeInt(lifetime);
  return seconds === 0 ? null : seconds;
}

function resolveVary(header: HeaderValue): 'none' | 'accept-encoding' | 'unsupported' {
  if (!header) {
    return 'none';
  }
  let varies = false;
  for (const raw of String(header).split(',')) {
    const name = raw.trim().toLowerCase();
    if (!name) {
      continue;
    }
    if (name !== 'accept-encoding') {
      return 'unsupported';
    }
    varies = true;
  }
  return varies ? 'accept-encoding' : 'none';
}

// @provenance rule: rule_mw_proxy_rfc9111_cacheability
export function evaluateCacheableResponse(
  status: number,
  response: Headers,
  request: Headers = {},
): CachePolicy | null {
  if (status !== 200 || response['set-cookie'] || !response['cache-control']) {
    return null;
  }
  const allowedOrigin = response['access-control-allow-origin'];
  if (allowedOrigin && allowedOrigin.trim() !== '*') {
    return null;
  }
  const directives = parseCacheControl(response['cache-control']);
  const ttlSeconds = resolveSharedTtlSeconds(directives);
  if (ttlSeconds === null) {
    return null;
  }
  const publicOrImmutable = directives.has('public') || directives.has('immutable');
  if (request.cookie && !publicOrImmutable) {
    return null;
  }
  const vary = resolveVary(response.vary);
  if (vary === 'unsupported') {
    return null;
  }
  return { ttlSeconds, publicOrImmutable, varyAcceptEncoding: vary === 'accept-encoding' };
}

export function isCacheableResponse(status: number, response: Headers, request: Headers = {}): boolean {
  return evaluateCacheableResponse(status, response, request) !== null;
}

export function buildCacheKey(url: string, acceptEncoding: HeaderValue, varyAcceptEncoding: boolean) {
  if (!varyAcceptEncoding) {
    return url;
  }
  return `${url}\0ae=${String(acceptEncoding ?? '').toLowerCase()}`;
}

// @provenance rule: rule_mw_cache_age
export function withinRequestAge(generatedAt: number, now: number, headers: Headers): boolean {
  if (!headers['cache-control']) {
    return true;
  }
  const limit = parseNonNegativeInt(parseCacheControl(headers['cache-control']).get('max-age'));
  return limit === null || now - generatedAt <= limit * 1000;
}

export function freshness(headers: Headers, ttlSeconds: number, requestAt: number, responseAt: number) {
  const age = parseNonNegativeInt(headers.age ?? '0');
  const date = headers.date ? Date.parse(headers.date) : responseAt;
  if (age === null || !Number.isFinite(date)) {
    return null;
  }
  // RFC 9111 §4.2.3: apparent age and corrected Age are alternatives, not additive.
  const generatedAt = Math.min(date, requestAt - age * 1000, responseAt);
  const expiresAt = generatedAt + ttlSeconds * 1000;
  return Date.now() < expiresAt ? { generatedAt, expiresAt } : null;
}
