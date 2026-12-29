import type { OutgoingHttpHeaders as Headers } from 'node:http';
import { parsePackConfigFromEnv, type PackConfig } from './configLoader.js';
import type { OriginMode } from './types/contracts.js';

function hasOriginHeaders(headers: Headers) {
  return headers['set-cookie'] || headers.location || headers['access-control-allow-origin'];
}

interface RoutingPolicy {
  mode: OriginMode;
  hostInvariantAssets: boolean;
}

export interface OriginRoute extends RoutingPolicy {
  browserOrigin: string;
  applicationOrigin: string;
  upstream: { hostname: string; port: number; host: string };
  syntheticHost: string;
  syntheticOrigin: string;
  realHostname: string;
  realPort: number;
  realHost: string;
  realOrigin: string;
  realOriginBuf: Buffer;
}

export type Route = OriginRoute | null;

export function upstreamHostname(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

export function upstreamPort(url: URL): number {
  if (url.port) {
    return Number(url.port);
  }
  return url.protocol === 'https:' ? 443 : 80;
}

const MAX_REWRITE_BODY_BYTES = 2 * 1024 * 1024;

const REWRITABLE_CONTENT_TYPES = [
  'text/html',
  'application/json',
  'text/x-script',
  'text/plain',
  'application/x-remix',
  'text/event-stream',
];

function stripDomainAttribute(value: string) {
  return String(value).replace(/;\s*domain\s*=\s*[^;]*/gi, '');
}

function stripCookieDomain(setCookieHeader: string): string;
function stripCookieDomain(setCookieHeader: string[]): string[];
function stripCookieDomain(setCookieHeader: string | string[]): string | string[];
function stripCookieDomain(setCookieHeader: string | string[]) {
  return Array.isArray(setCookieHeader)
    ? setCookieHeader.map(stripDomainAttribute)
    : stripDomainAttribute(setCookieHeader);
}

function isRewritableContentType(contentType: Headers['content-type']) {
  if (typeof contentType !== 'string') {
    return false;
  }
  const lower = contentType.split(';')[0].trim().toLowerCase();
  if (REWRITABLE_CONTENT_TYPES.includes(lower)) {
    return true;
  }
  return lower.endsWith('+json');
}

function isStaticAssetPath(pathname: string) {
  return /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|ico|wasm|mp4|webm|map)$/i.test(pathname);
}

class SyntheticOriginRouter {
  private readonly _bySyntheticHost = new Map<string, OriginRoute>();
  private readonly _passthroughMismatches = new Map<string, number>();

  constructor(private _explicitConfig: PackConfig | null = null) {}

  configure(packConfig: PackConfig | null) {
    this._explicitConfig = packConfig;
    for (const rec of this._bySyntheticHost.values()) {
      const policy = this.getOriginPolicy(rec.realOrigin);
      rec.mode = policy.mode;
      rec.hostInvariantAssets = policy.hostInvariantAssets;
    }
  }

  getOriginPolicy(applicationOrigin: string): RoutingPolicy {
    const config = this._explicitConfig ?? parsePackConfigFromEnv(process.env);
    const override = config.origins?.[applicationOrigin];
    const rewrite = applicationOrigin.startsWith('https:') || (override?.mode ?? config.originMode) === 'rewrite';
    const hostInvariantAssets =
      typeof override?.hostInvariantAssets === 'boolean'
        ? override.hostInvariantAssets
        : Boolean(config.hostInvariantAssets);
    return { mode: rewrite ? 'rewrite' : 'passthrough', hostInvariantAssets };
  }

  register(syntheticHost: string, realHost: string) {
    const synKey = syntheticHost.toLowerCase();
    if (!synKey || !realHost) {
      return null;
    }
    const u = new URL(/^https?:\/\//.test(realHost) ? realHost : `http://${realHost}`);
    const realHostname = upstreamHostname(u);
    const realPort = upstreamPort(u);
    const realOrigin = u.origin;
    const syntheticOrigin = `${u.protocol}//${synKey}`;
    const policy = this.getOriginPolicy(realOrigin);
    const rec: OriginRoute = {
      browserOrigin: syntheticOrigin,
      applicationOrigin: realOrigin,
      upstream: { hostname: realHostname, port: realPort, host: u.host },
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
    this._bySyntheticHost.delete(syntheticHost.toLowerCase());
  }

  resolve(hostHeader: string | undefined): Route {
    if (!hostHeader) {
      return null;
    }
    return this._bySyntheticHost.get(hostHeader.toLowerCase()) || null;
  }

  private routePolicy(route: OriginRoute) {
    return this._explicitConfig ? route : this.getOriginPolicy(route.realOrigin);
  }

  getMode(applicationOrigin: string) {
    return this.getOriginPolicy(applicationOrigin).mode;
  }

  getCacheKeyUrl(parsed: URL, syn: Route) {
    if (!syn) {
      return parsed.href;
    }
    const policy = this.routePolicy(syn);
    if (policy.mode === 'rewrite' || policy.hostInvariantAssets) {
      return `${syn.realOrigin}${parsed.pathname}${parsed.search}`;
    }
    return parsed.href;
  }

  // @provenance rule: rule_mw_pack_renderers_origin_routing

  /** @function prepareUpstreamHeaders */
  prepareUpstreamHeaders(syn: OriginRoute, cleanReqHeaders: Headers, pathname: string) {
    const { mode } = this.routePolicy(syn);
    const out = { ...cleanReqHeaders };
    if (mode === 'rewrite') {
      out.host = syn.realHost;
      if (out.origin === syn.syntheticOrigin) {
        out.origin = syn.realOrigin;
      }
      if (typeof out.referer === 'string' && out.referer.startsWith(syn.syntheticOrigin)) {
        out.referer = syn.realOrigin + out.referer.slice(syn.syntheticOrigin.length);
      }
      if (!isStaticAssetPath(pathname)) {
        delete out['accept-encoding'];
      }
    } else {
      out.host = syn.syntheticHost;
    }
    return { headers: out, mode };
  }

  private _recordPassthroughMismatch(applicationOrigin: string) {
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
    if (!syn || !hasOriginHeaders(headers)) {
      return headers;
    }
    const mode = this.routePolicy(syn).mode;
    const out = { ...headers };
    if (out['set-cookie']) {
      out['set-cookie'] = stripCookieDomain(out['set-cookie']);
    }
    if (mode === 'rewrite') {
      if (typeof out.location === 'string' && out.location.startsWith(syn.realOrigin)) {
        out.location = syn.syntheticOrigin + out.location.slice(syn.realOrigin.length);
      }
      if (
        typeof out['access-control-allow-origin'] === 'string' &&
        out['access-control-allow-origin'].trim() === syn.realOrigin
      ) {
        out['access-control-allow-origin'] = syn.syntheticOrigin;
      }
    } else if (typeof out.location === 'string' && out.location.startsWith(syn.realOrigin)) {
      this._recordPassthroughMismatch(syn.realOrigin);
    }
    return out;
  }

  rewriteResponseRawHeaders(rawHeaders: string[], syn: Route) {
    if (!syn) {
      return rawHeaders;
    }
    const mode = this.routePolicy(syn).mode;
    const out = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const lower = String(name).toLowerCase();
      let val = rawHeaders[i + 1];
      if (lower === 'set-cookie') {
        val = stripCookieDomain(val);
      } else if (mode === 'rewrite') {
        if (lower === 'location' && val.startsWith(syn.realOrigin)) {
          val = syn.syntheticOrigin + val.slice(syn.realOrigin.length);
        } else if (lower === 'access-control-allow-origin' && val.trim() === syn.realOrigin) {
          val = syn.syntheticOrigin;
        }
      } else if (lower === 'location' && val.startsWith(syn.realOrigin)) {
        this._recordPassthroughMismatch(syn.realOrigin);
      }
      out.push(name, val);
    }
    return out;
  }

  shouldInspectBody(syn: Route, status: number, resHeaders: Headers, isCacheable: boolean, pathname: string) {
    if (!syn || isCacheable || isStaticAssetPath(pathname)) {
      return false;
    }
    if (this.routePolicy(syn).mode !== 'rewrite') {
      return false;
    }
    if ([204, 304].includes(status)) {
      return false;
    }
    const ce = String(resHeaders['content-encoding'] || '')
      .trim()
      .toLowerCase();
    if (ce && ce !== 'identity') {
      return false;
    }
    if (!isRewritableContentType(resHeaders['content-type'])) {
      return false;
    }
    const cl = Number(resHeaders['content-length']);
    if (Number.isFinite(cl) && cl > MAX_REWRITE_BODY_BYTES) {
      return false;
    }
    return true;
  }

  rewriteDynamicBody(bodyBuf: Buffer, syn: Route) {
    if (!syn || bodyBuf.length === 0) {
      return { body: bodyBuf, changed: false };
    }
    if (bodyBuf.indexOf(syn.realOriginBuf) === -1) {
      return { body: bodyBuf, changed: false };
    }
    const text = bodyBuf.toString('utf8');
    const replaced = text.replaceAll(syn.realOrigin, () => syn.syntheticOrigin);
    if (replaced === text) {
      return { body: bodyBuf, changed: false };
    }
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
