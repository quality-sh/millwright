type Headers = import('node:http').IncomingHttpHeaders;

const DEFAULT_IMMUTABLE_TTL_SEC = 3600;

function parseCacheControl(headerValue: unknown) {
  const directives = new Map<string, string | true>();
  if (!headerValue || typeof headerValue !== 'string')
    return directives;
  for (const rawPart of headerValue.split(',')) {
    const part = rawPart.trim();
    if (!part)
      continue;
    const eq = part.indexOf('=');
    if (eq === -1) {
      directives.set(part.toLowerCase(), true);
    } else {
      const name = part.slice(0, eq).trim().toLowerCase();
      let val = part.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
        val = val.slice(1, -1);
      directives.set(name, val);
    }
  }
  return directives;
}

function parseNonNegativeInt(val: unknown) {
  if (typeof val !== 'string' || !/^\d+$/.test(val))
    return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const ASSET_DESTINATIONS = new Set(['script', 'style', 'font', 'image', 'audio', 'video', 'track']);
const ASSET_PATH = /\.(?:m?js|css|woff2?|ttf|otf|png|jpe?g|webp|gif|ico|svg|avif)$/i;

// @provenance rule: rule_mw_proxy_static_assets
function isEligibleRequest(method: string | undefined, url: string, headers: Headers, secure = false) {
  if (method !== 'GET')
    return false;
  if (!url || !url.startsWith(secure ? 'https://' : 'http://'))
    return false;
  if (!headers)
    return false;
  const destination = headers['sec-fetch-dest'];
  if (destination !== undefined ? typeof destination !== 'string' || !ASSET_DESTINATIONS.has(destination) : !ASSET_PATH.test(url.split(/[?#]/, 1)[0]))
    return false;
  if (headers.authorization || headers.range || headers['if-none-match'] || headers['if-modified-since'])
    return false;
  if (headers['cache-control']) {
    const directives = parseCacheControl(headers['cache-control']);
    if (directives.has('no-store') || directives.has('no-cache') || parseNonNegativeInt(directives.get('max-age')) === 0)
      return false;
  }
  return !headers.pragma || !String(headers.pragma).toLowerCase().includes('no-cache');
}

// @provenance rule: rule_mw_proxy_rfc9111_cacheability
function evaluateCacheableResponse(status: number, resHeaders: Headers, reqHeaders: Headers = {}) {
  if (status !== 200)
    return null;
  if (!resHeaders)
    return null;
  if (resHeaders['set-cookie'])
    return null;

  const rawCc = resHeaders['cache-control'];
  if (!rawCc || typeof rawCc !== 'string')
    return null;

  const cc = parseCacheControl(rawCc);
  if (
    cc.has('no-store') ||
    cc.has('private') ||
    cc.has('no-cache') ||
    cc.has('must-revalidate') ||
    cc.has('proxy-revalidate')
  ) {
    return null;
  }

  const sMaxAge = cc.has('s-maxage') ? parseNonNegativeInt(cc.get('s-maxage')) : null;
  const maxAge = cc.has('max-age') ? parseNonNegativeInt(cc.get('max-age')) : null;
  const isImmutable = cc.has('immutable');
  const isPublic = cc.has('public');

  if (cc.has('s-maxage') && (sMaxAge === null || sMaxAge === 0))
    return null;
  if (sMaxAge === null && cc.has('max-age') && (maxAge === null || maxAge === 0))
    return null;

  let ttlSeconds = null;
  if (sMaxAge !== null && sMaxAge > 0) {
    ttlSeconds = sMaxAge;
  } else if (maxAge !== null && maxAge > 0) {
    ttlSeconds = maxAge;
  } else if (isImmutable) {
    ttlSeconds = DEFAULT_IMMUTABLE_TTL_SEC;
  } else {
    return null;
  }

  const publicOrImmutable = isPublic || isImmutable;
  if (reqHeaders.cookie && !publicOrImmutable)
    return null;

  let varyAcceptEncoding = false;
  const rawVary = resHeaders.vary;
  if (rawVary) {
    const varyTokens = String(rawVary)
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
    for (const token of varyTokens) {
      if (token === 'accept-encoding') {
        varyAcceptEncoding = true;
      } else {
        return null;
      }
    }
  }

  const acao = resHeaders['access-control-allow-origin'];
  if (acao && String(acao).trim() !== '*')
    return null;

  return { ttlSeconds, publicOrImmutable, varyAcceptEncoding };
}

function isCacheableResponse(status: number, resHeaders: Headers, reqHeaders: Headers = {}) {
  return evaluateCacheableResponse(status, resHeaders, reqHeaders) !== null;
}

function buildCacheKey(url: string, acceptEncoding: unknown, varyAcceptEncoding: boolean) {
  if (!varyAcceptEncoding)
    return url;
  return `${url}\0ae=${String(acceptEncoding || '').toLowerCase()}`;
}

// @provenance rule: rule_mw_cache_age
function withinRequestAge(generatedAt: number, now: number, headers: Headers) {
  if (!headers['cache-control']) return true;
  const limit = parseNonNegativeInt(parseCacheControl(headers['cache-control']).get('max-age'));
  return limit === null || now - generatedAt <= limit * 1000;
}

export function freshness(headers: Headers, ttlSeconds: number, requestAt: number, responseAt: number) {
  const age = parseNonNegativeInt(headers.age ?? '0');
  const date = headers.date ? Date.parse(headers.date) : responseAt;
  if (age === null || !Number.isFinite(date)) return null;
  // RFC 9111 §4.2.3: apparent age and corrected Age are alternatives, not additive.
  const generatedAt = Math.min(date, requestAt - age * 1000, responseAt);
  const expiresAt = generatedAt + ttlSeconds * 1000;
  if (Date.now() >= expiresAt) return null;
  return { generatedAt, expiresAt };
}

export {
  parseCacheControl, parseNonNegativeInt, isEligibleRequest, evaluateCacheableResponse,
  isCacheableResponse, buildCacheKey, withinRequestAge,
};
