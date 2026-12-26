'use strict';

// Clean, general Synthetic-Origin Router for Millwright's --pack-renderers mode.
//
// Combines two complementary strategies per target HTTP origin (e.g. http://localhost:3000):
// 1. Strategy #1 ('passthrough-host', default):
//    Routes `http://t<id>.localhost:<port>` to the target host while preserving
//    `Host: t<id>.localhost:<port>` and `Origin`. Apps that honor the request Host
//    automatically emit matching redirects, JSON payloads, emails, CORS, and WebAuthn
//    origins with zero body rewriting.
// 2. Strategy #2 ('rewrite-origin', automatic fallback):
//    Triggered automatically for an origin if the server rejects `t<id>.localhost`
//    (HTTP 400/403/421) OR ignores Host and still emits `http://localhost:<port>` in a
//    `Location` header or dynamic text/HTML/JSON response body. Forwards the real `Host`,
//    strips `Domain=` on `Set-Cookie`, rewrites `Location` / `Access-Control-Allow-Origin`,
//    and performs a fast Buffer.indexOf check + rewrite on small dynamic text/HTML/JSON
//    responses only (never touching binary assets or cached static files).

const MAX_REWRITE_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for dynamic text inspection

const REWRITABLE_CONTENT_TYPES = [
  'text/html',
  'application/json',
  'text/x-script',
  'text/plain',
  'application/x-remix',
  'text/event-stream',
];

function stripCookieDomain(setCookieHeader) {
  const stripOne = (val) => String(val).replace(/;\s*domain\s*=\s*[^;]*/gi, '');
  if (Array.isArray(setCookieHeader))
    return setCookieHeader.map(stripOne);
  return stripOne(setCookieHeader);
}

function isRewritableContentType(contentType) {
  if (!contentType || typeof contentType !== 'string')
    return false;
  const lower = contentType.split(';')[0].trim().toLowerCase();
  if (REWRITABLE_CONTENT_TYPES.includes(lower))
    return true;
  return lower.endsWith('+json');
}

function isStaticAssetPath(pathname) {
  return /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|ico|wasm|mp4|webm|map)$/i.test(pathname || '');
}

// @provenance rule: rule_mw_pack_renderers_origin_routing
class SyntheticOriginRouter {
  constructor() {
    // syntheticHostLower -> rec
    this._bySyntheticHost = new Map();
    // realOrigin -> 'passthrough-host' | 'rewrite-origin'
    this._originMode = new Map();
  }

  register(syntheticHost, realHost) {
    const synKey = String(syntheticHost || '').toLowerCase();
    if (!synKey || !realHost)
      return null;
    const u = new URL(`http://${realHost}`);
    const realHostname = u.hostname.startsWith('[') && u.hostname.endsWith(']')
      ? u.hostname.slice(1, -1)
      : u.hostname;
    const realPort = u.port ? Number(u.port) : 80;
    const realOrigin = u.origin;
    const syntheticOrigin = `http://${synKey}`;
    const rec = {
      syntheticHost: synKey,
      syntheticOrigin,
      realHostname,
      realPort,
      realHost: u.host,
      realOrigin,
      realOriginBuf: Buffer.from(realOrigin, 'utf8'),
    };
    this._bySyntheticHost.set(synKey, rec);
    if (!this._originMode.has(realOrigin)) {
      this._originMode.set(realOrigin, 'passthrough-host');
    }
    return rec;
  }

  unregister(syntheticHost) {
    this._bySyntheticHost.delete(String(syntheticHost || '').toLowerCase());
  }

  resolve(hostHeader) {
    if (!hostHeader)
      return null;
    return this._bySyntheticHost.get(String(hostHeader).toLowerCase()) || null;
  }

  getMode(realOrigin) {
    return this._originMode.get(realOrigin) || 'passthrough-host';
  }

  promoteToRewrite(realOrigin) {
    this._originMode.set(realOrigin, 'rewrite-origin');
  }

  // Prepare outbound upstream headers according to the origin's current strategy (#1 or #2)
  prepareUpstreamHeaders(syn, cleanReqHeaders, pathname) {
    const mode = this.getMode(syn.realOrigin);
    const out = { ...cleanReqHeaders };
    if (mode === 'rewrite-origin') {
      out.host = syn.realHost;
      if (out.origin === syn.syntheticOrigin)
        out.origin = syn.realOrigin;
      if (typeof out.referer === 'string' && out.referer.startsWith(syn.syntheticOrigin))
        out.referer = syn.realOrigin + out.referer.slice(syn.syntheticOrigin.length);
    } else {
      // Strategy #1: preserve synthetic Host & Origin so Host-aware frameworks stay in-origin
      out.host = syn.syntheticHost;
    }
    // On dynamic loopback requests (non-static), request identity encoding so we can detect
    // or rewrite emitted realOrigin URLs in HTML/JSON without gzip decode/re-encode overhead.
    if (!isStaticAssetPath(pathname)) {
      delete out['accept-encoding'];
    }
    return { headers: out, mode };
  }

  // Returns true if a Strategy #1 response looks like a Host-allowlist rejection that should
  // be retried transparently under Strategy #2 ('rewrite-origin').
  shouldRetryWithRealHost(mode, status, method) {
    if (mode !== 'passthrough-host')
      return false;
    if (status !== 400 && status !== 403 && status !== 421)
      return false;
    // Safe to retry idempotent methods automatically
    return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  }

  rewriteResponseHeadersObj(headers, syn) {
    if (!syn || !headers)
      return headers;
    const out = { ...headers };
    if (out['set-cookie']) {
      out['set-cookie'] = stripCookieDomain(out['set-cookie']);
    }
    if (typeof out.location === 'string' && out.location.startsWith(syn.realOrigin)) {
      this.promoteToRewrite(syn.realOrigin);
      out.location = syn.syntheticOrigin + out.location.slice(syn.realOrigin.length);
    }
    if (typeof out['access-control-allow-origin'] === 'string' && out['access-control-allow-origin'].trim() === syn.realOrigin) {
      out['access-control-allow-origin'] = syn.syntheticOrigin;
    }
    return out;
  }

  rewriteResponseRawHeaders(rawHeaders, syn) {
    if (!syn || !Array.isArray(rawHeaders))
      return rawHeaders;
    const out = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const lower = String(name).toLowerCase();
      let val = rawHeaders[i + 1];
      if (lower === 'set-cookie') {
        val = stripCookieDomain(val);
      } else if (lower === 'location' && typeof val === 'string' && val.startsWith(syn.realOrigin)) {
        this.promoteToRewrite(syn.realOrigin);
        val = syn.syntheticOrigin + val.slice(syn.realOrigin.length);
      } else if (lower === 'access-control-allow-origin' && typeof val === 'string' && val.trim() === syn.realOrigin) {
        val = syn.syntheticOrigin;
      }
      out.push(name, val);
    }
    return out;
  }

  shouldInspectBody(syn, status, resHeaders, isCacheable, pathname) {
    if (!syn || isCacheable || isStaticAssetPath(pathname))
      return false;
    if (status === 204 || status === 304)
      return false;
    if (!resHeaders)
      return false;
    const ce = String(resHeaders['content-encoding'] || '').trim().toLowerCase();
    if (ce && ce !== 'identity')
      return false;
    if (!isRewritableContentType(resHeaders['content-type']))
      return false;
    const cl = Number(resHeaders['content-length']);
    if (Number.isFinite(cl) && cl > MAX_REWRITE_BODY_BYTES)
      return false;
    return true;
  }

  // Fast-path Buffer scan: zero string allocation when realOrigin is absent.
  // When present, promotes the origin to 'rewrite-origin' and rewrites all occurrences.
  rewriteDynamicBody(bodyBuf, syn) {
    if (!syn || !bodyBuf || bodyBuf.length === 0)
      return { body: bodyBuf, changed: false };
    if (bodyBuf.indexOf(syn.realOriginBuf) === -1)
      return { body: bodyBuf, changed: false };
    this.promoteToRewrite(syn.realOrigin);
    const text = bodyBuf.toString('utf8');
    const replaced = text.split(syn.realOrigin).join(syn.syntheticOrigin);
    return { body: Buffer.from(replaced, 'utf8'), changed: true };
  }
}

module.exports = {
  SyntheticOriginRouter,
  stripCookieDomain,
  isRewritableContentType,
  MAX_REWRITE_BODY_BYTES,
};
