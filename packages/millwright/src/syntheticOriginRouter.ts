type PackConfig = import('./configLoader').PackConfig;
export type Route = ReturnType<SyntheticOriginRouter['register']>;
type Headers = import('node:http').OutgoingHttpHeaders;

// Explicit, declarative Synthetic-Origin Router for Millwright's --pack-renderers mode.
//
// Separates three distinct concepts for every packed HTTP origin:
//   - browserOrigin:     the synthetic loopback origin Chromium sees (e.g. http://t1-o0.localhost:3000)
//   - applicationOrigin: the original application origin (e.g. http://localhost:3000)
//   - upstream:          the actual network destination ({ hostname, port, host })
//
// Two explicit, declared routing modes (configured via millwright.config.* or --pack-origin-mode;
// NEVER silently switched mid-run on HTTP 403/400 responses):
//
// 1. 'passthrough' (default):
//    Forwards `Host: <browserHost>` and `Origin` unchanged, strips `Domain=` on `Set-Cookie`
//    so cookies remain strictly host-only, and performs ZERO response-body rewriting or
//    automatic retries. Cache entries stay slot-scoped unless `hostInvariantAssets: true` is
//    explicitly declared for the origin.
//
// 2. 'rewrite' (explicit opt-in):
//    Forwards the real application `Host`, `Origin`, and `Referer`; strips `Domain=` on
//    `Set-Cookie`; rewrites `Location`, `Access-Control-Allow-Origin`, and small dynamic
//    HTML/JSON/text response bodies back to `browserOrigin`. Because upstream always receives
//    the real `Host`, public RFC 9111 static assets safely share cache entries per `applicationOrigin`.

import { parsePackConfigFromEnv } from './configLoader.js';

const MAX_REWRITE_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for dynamic text inspection

const REWRITABLE_CONTENT_TYPES = [
  'text/html',
  'application/json',
  'text/x-script',
  'text/plain',
  'application/x-remix',
  'text/event-stream',
];

function stripCookieDomain(setCookieHeader: string): string;
function stripCookieDomain(setCookieHeader: string[]): string[];
function stripCookieDomain(setCookieHeader: string | string[]): string | string[];
function stripCookieDomain(setCookieHeader: string | string[]) {
  const stripOne: (val: string) => string = (val) => String(val).replace(/;\s*domain\s*=\s*[^;]*/gi, '');
  if (Array.isArray(setCookieHeader))
    return setCookieHeader.map(stripOne);
  return stripOne(setCookieHeader);
}

function isRewritableContentType(contentType: unknown) {
  if (!contentType || typeof contentType !== 'string')
    return false;
  const lower = contentType.split(';')[0].trim().toLowerCase();
  if (REWRITABLE_CONTENT_TYPES.includes(lower))
    return true;
  return lower.endsWith('+json');
}

function isStaticAssetPath(pathname: string) {
  return /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|ico|wasm|mp4|webm|map)$/i.test(pathname || '');
}

class SyntheticOriginRouter {
  _bySyntheticHost;
  _explicitConfig;
  _passthroughMismatches;

  constructor(initialConfig: PackConfig | null = null) {
    // syntheticHostLower -> route record
    this._bySyntheticHost = new Map<string, NonNullable<Route>>();
    // Explicit override passed via configure(); if null, reads live env policy
    this._explicitConfig = initialConfig || null;
    // Diagnostic counter: origins in 'passthrough' mode that emitted applicationOrigin in Location
    this._passthroughMismatches = new Map<string, number>();
  }

  configure(packConfig: PackConfig) {
    this._explicitConfig = packConfig || null;
    // Refresh policy flags on already-registered routes
    for (const rec of this._bySyntheticHost.values()) {
      const policy = this.getOriginPolicy(rec.realOrigin);
      rec.mode = policy.mode;
      rec.hostInvariantAssets = policy.hostInvariantAssets;
    }
  }

  _activeConfig() {
    return this._explicitConfig || parsePackConfigFromEnv(process.env);
  }

  getOriginPolicy(applicationOrigin: string) {
    const cfg = this._activeConfig();
    const override = cfg.origins && cfg.origins[applicationOrigin];
    // The TLS peer and virtual host must both be the upstream application.
    const mode = applicationOrigin.startsWith('https:') ? 'rewrite' :
      (override && override.mode) || cfg.originMode || 'passthrough';
    const hostInvariantAssets = override && typeof override.hostInvariantAssets === 'boolean'
      ? override.hostInvariantAssets
      : Boolean(cfg.hostInvariantAssets);
    return {
      mode: mode === 'rewrite' ? 'rewrite' : 'passthrough',
      hostInvariantAssets,
    };
  }

  register(syntheticHost: string, realHost: string) {
    const synKey = String(syntheticHost || '').toLowerCase();
    if (!synKey || !realHost)
      return null;
    const u = new URL(/^https?:\/\//.test(realHost) ? realHost : `http://${realHost}`);
    const realHostname = u.hostname.startsWith('[') && u.hostname.endsWith(']')
      ? u.hostname.slice(1, -1)
      : u.hostname;
    const realPort = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    const realOrigin = u.origin;
    const syntheticOrigin = `${u.protocol}//${synKey}`;
    const policy = this.getOriginPolicy(realOrigin);
    const rec = {
      // Explicit 3-value origin model
      browserOrigin: syntheticOrigin,
      applicationOrigin: realOrigin,
      upstream: { hostname: realHostname, port: realPort, host: u.host },
      // Backwards-compatible aliases
      syntheticHost: synKey,
      syntheticOrigin,
      realHostname,
      realPort,
      realHost: u.host,
      realOrigin,
      realOriginBuf: Buffer.from(realOrigin, 'utf8'),
      mode: policy.mode,
      hostInvariantAssets: policy.hostInvariantAssets,
    };
    this._bySyntheticHost.set(synKey, rec);
    return rec;
  }

  unregister(syntheticHost: string) {
    this._bySyntheticHost.delete(String(syntheticHost || '').toLowerCase());
  }

  resolve(hostHeader: string) {
    if (!hostHeader)
      return null;
    return this._bySyntheticHost.get(String(hostHeader).toLowerCase()) || null;
  }

  getMode(applicationOrigin: string) {
    return this.getOriginPolicy(applicationOrigin).mode;
  }

  // Compute safe cache key URL:
  // - In 'rewrite' mode, upstream always receives the real Host -> safe to share per applicationOrigin.
  // - In 'passthrough' mode, share per applicationOrigin ONLY if hostInvariantAssets is explicitly true;
  //   otherwise keep cache key slot-scoped (parsed.href) so host-dependent assets without Vary: Host never bleed.
  getCacheKeyUrl(parsed: URL, syn: Route) {
    if (!syn)
      return parsed.href;
    const policy = this.getOriginPolicy(syn.realOrigin);
    if (policy.mode === 'rewrite' || policy.hostInvariantAssets) {
      return `${syn.realOrigin}${parsed.pathname}${parsed.search}`;
    }
    return parsed.href;
  }

  // Prepare outbound upstream headers according to the origin's declared mode ('passthrough' | 'rewrite')
  // @provenance rule: rule_mw_pack_renderers_origin_routing

  /** @function prepareUpstreamHeaders */
  prepareUpstreamHeaders(syn: NonNullable<Route>, cleanReqHeaders: Headers, pathname: string) {
    const policy = this.getOriginPolicy(syn.realOrigin);
    const mode = policy.mode;
    const out = { ...cleanReqHeaders };
    if (mode === 'rewrite') {
      out.host = syn.realHost;
      if (out.origin === syn.syntheticOrigin)
        out.origin = syn.realOrigin;
      if (typeof out.referer === 'string' && out.referer.startsWith(syn.syntheticOrigin))
        out.referer = syn.realOrigin + out.referer.slice(syn.syntheticOrigin.length);
      // On dynamic requests in rewrite mode, request identity encoding so text/HTML/JSON URLs
      // can be rewritten cleanly without gzip decode/re-encode overhead.
      if (!isStaticAssetPath(pathname)) {
        delete out['accept-encoding'];
      }
    } else {
      // Explicit 'passthrough' mode: preserve synthetic Host, Origin, and Accept-Encoding untouched
      out.host = syn.syntheticHost;
    }
    return { headers: out, mode };
  }

  _recordPassthroughMismatch(applicationOrigin: string) {
    this._passthroughMismatches.set(
      applicationOrigin,
      (this._passthroughMismatches.get(applicationOrigin) || 0) + 1,
    );
  }

  getDiagnostics() {
    return {
      passthroughOriginMismatches: Object.fromEntries(this._passthroughMismatches.entries()),
    };
  }

  rewriteResponseHeadersObj(headers: Headers, syn: Route) {
    if (!syn || !headers)
      return headers;
    const mode = this.getOriginPolicy(syn.realOrigin).mode;
    const out = { ...headers };
    if (out['set-cookie']) {
      out['set-cookie'] = stripCookieDomain(out['set-cookie']);
    }
    if (mode === 'rewrite') {
      if (typeof out.location === 'string' && out.location.startsWith(syn.realOrigin)) {
        out.location = syn.syntheticOrigin + out.location.slice(syn.realOrigin.length);
      }
      if (typeof out['access-control-allow-origin'] === 'string' && out['access-control-allow-origin'].trim() === syn.realOrigin) {
        out['access-control-allow-origin'] = syn.syntheticOrigin;
      }
    } else if (typeof out.location === 'string' && out.location.startsWith(syn.realOrigin)) {
      this._recordPassthroughMismatch(syn.realOrigin);
    }
    return out;
  }

  rewriteResponseRawHeaders(rawHeaders: string[], syn: Route) {
    if (!syn || !Array.isArray(rawHeaders))
      return rawHeaders;
    const mode = this.getOriginPolicy(syn.realOrigin).mode;
    const out = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const lower = String(name).toLowerCase();
      let val = rawHeaders[i + 1];
      if (lower === 'set-cookie') {
        val = stripCookieDomain(val);
      } else if (mode === 'rewrite') {
        if (lower === 'location' && typeof val === 'string' && val.startsWith(syn.realOrigin)) {
          val = syn.syntheticOrigin + val.slice(syn.realOrigin.length);
        } else if (lower === 'access-control-allow-origin' && typeof val === 'string' && val.trim() === syn.realOrigin) {
          val = syn.syntheticOrigin;
        }
      } else if (lower === 'location' && typeof val === 'string' && val.startsWith(syn.realOrigin)) {
        this._recordPassthroughMismatch(syn.realOrigin);
      }
      out.push(name, val);
    }
    return out;
  }

  shouldInspectBody(syn: Route, status: number, resHeaders: Headers, isCacheable: boolean, pathname: string) {
    if (!syn || isCacheable || isStaticAssetPath(pathname))
      return false;
    // Only inspect/rewrite dynamic response bodies when 'rewrite' mode is explicitly declared
    if (this.getOriginPolicy(syn.realOrigin).mode !== 'rewrite')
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

  // Fast Buffer.indexOf check + rewrite for dynamic text/HTML/JSON in explicit 'rewrite' mode
  rewriteDynamicBody(bodyBuf: Buffer, syn: Route) {
    if (!syn || !bodyBuf || bodyBuf.length === 0)
      return { body: bodyBuf, changed: false };
    if (bodyBuf.indexOf(syn.realOriginBuf) === -1)
      return { body: bodyBuf, changed: false };
    const text = bodyBuf.toString('utf8');
    const replaced = text.split(syn.realOrigin).join(syn.syntheticOrigin);
    if (replaced === text)
      return { body: bodyBuf, changed: false };
    return { body: Buffer.from(replaced, 'utf8'), changed: true };
  }
}

export {
  SyntheticOriginRouter,
  MAX_REWRITE_BODY_BYTES,
  stripCookieDomain,
  isRewritableContentType,
  isStaticAssetPath,
};
