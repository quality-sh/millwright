type ProxySocket = import('node:net').Socket & {proxyOrigin: URL, packedRoute: import('./syntheticOriginRouter').Route | null};
type Headers = http.IncomingHttpHeaders;
type CacheResult = ReturnType<SharedAssetProxy['_store']> | false;
type SettleCache = (entry: CacheResult) => void;

import http = require('node:http');
import https = require('node:https');
const upstreamStats: typeof import('./upstreamStats') | null = process.env.MILLWRIGHT_UPSTREAM_STATS === '1' ? require('./upstreamStats') : null;
import net = require('node:net');
import tls = require('node:tls');
import { localIdentity } from './localIdentity.js';
import { SyntheticOriginRouter, MAX_REWRITE_BODY_BYTES } from './syntheticOriginRouter.js';

const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const DEFAULT_IMMUTABLE_TTL_SEC = 3600;
const HASHED_MODULE = /^\/assets\/[\w.-]+-[\w-]{8,}\.js$/;
const HASHED_CLASSIC = /^\/public\/build\/[\w-]+\.[a-f0-9]{20}\.js$/;

let manifest: Map<string, string> | undefined;

function pinnedDigest(url: URL) {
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

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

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

const CACHE_HEADER_EXCLUSIONS = new Set([...HOP_BY_HOP_HEADERS, 'content-length', 'set-cookie']);

function connectionExclusions(base: ReadonlySet<string>, connection: string) {
  const drop = new Set(base);
  for (const token of connection.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) drop.add(name);
  }
  return drop;
}

function stripHopByHopRawHeaders(rawHeaders: string[]) {
  let drop = HOP_BY_HOP_HEADERS;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'connection')
      drop = connectionExclusions(drop, rawHeaders[i + 1] || '');
  }
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (drop.has(String(name).toLowerCase()))
      continue;
    out.push(name, value);
  }
  return out;
}

function stripHopByHopHeaders(headers: Headers, base = HOP_BY_HOP_HEADERS) {
  const drop = typeof headers.connection === 'string' ? connectionExclusions(base, headers.connection) : base;
  const clean: http.OutgoingHttpHeaders = {};
  for (const k of Object.keys(headers)) {
    const v = headers[k];
    if (v === undefined)
      continue;
    if (drop.has(k.toLowerCase()))
      continue;
    clean[k] = v;
  }
  return clean;
}

function buildCacheKey(url: string, acceptEncoding: unknown, varyAcceptEncoding: boolean) {
  if (!varyAcceptEncoding)
    return url;
  return `${url}\0ae=${String(acceptEncoding || '').toLowerCase()}`;
}

function parseConnectTarget(authority: string | undefined) {
  if (!authority || typeof authority !== 'string')
    return null;
  let host;
  let portStr;
  if (authority.startsWith('[')) {
    const idx = authority.lastIndexOf(']:');
    if (idx === -1)
      return null;
    host = authority.slice(1, idx);
    portStr = authority.slice(idx + 2);
  } else {
    const idx = authority.lastIndexOf(':');
    if (idx === -1)
      return null;
    host = authority.slice(0, idx);
    portStr = authority.slice(idx + 1);
  }
  const port = parseNonNegativeInt(portStr);
  if (!host || !port || port > 65535)
    return null;
  return { host, port };
}

// @provenance rule: rule_mw_cache_age
function withinRequestAge(generatedAt: number, now: number, headers: Headers) {
  if (!headers['cache-control']) return true;
  const limit = parseNonNegativeInt(parseCacheControl(headers['cache-control']).get('max-age'));
  return limit === null || now - generatedAt <= limit * 1000;
}

class SharedAssetProxy {
  declare _h2: Map<string, import('./upstreamH2').OriginPool>;
  _maxBytes;
  _totalBytes;
  _entries;
  declare _moduleHosts: Map<string, string>;
  declare _inflight: Map<string, Promise<CacheResult>>;
  declare _requests: Set<(err: unknown) => void>;
  _router;
  _server: http.Server | null;
  _port;
  _startPromise: Promise<string> | null;
  declare identity?: ReturnType<typeof localIdentity>;
  declare _agent: http.Agent | null;
  _activeSockets;
  hits;
  misses;
  bypassed;
  tunnels;
  bytesSaved;

  packedIdentity: ReturnType<typeof localIdentity> | undefined;
  origin: URL | undefined;
  _tlsHttp: http.Server | undefined;
  slotCache: SharedAssetProxy | undefined;
  resetToken: string | null = null;

  retainResponse(req: http.IncomingMessage, res: import('./upstreamH2').Response, url: string) {
    return false;
  }

  constructor(maxBytes = MAX_TOTAL_BYTES) {
    this._h2 = new Map();
    this._maxBytes = maxBytes;
    this._totalBytes = 0;
    this._entries = new Map<string, NonNullable<ReturnType<SharedAssetProxy['_store']>>>();
    this._moduleHosts = new Map();
    this._inflight = new Map();
    this._requests = new Set();
    this._router = new SyntheticOriginRouter();
    this._server = null;
    this._port = 0;
    this._startPromise = null;
    this._agent = this._createAgent();
    this._activeSockets = new Set<import('node:stream').Duplex>();

    this.hits = 0;
    this.misses = 0;
    this.bypassed = 0;
    this.tunnels = 0;
    this.bytesSaved = 0;
  }

  _lookup(url: string, reqHeaders: Headers) {
    const now = Date.now();
    return this._lookupKey(url, reqHeaders, now) ??
      this._lookupKey(buildCacheKey(url, reqHeaders['accept-encoding'], true), reqHeaders, now);
  }

  private _lookupKey(key: string, reqHeaders: Headers, now: number) {
    const entry = this._entries.get(key);
    if (!entry)
      return null;
    if (now >= entry.expiresAt) {
      this._entries.delete(key);
      this._totalBytes -= entry.size;
      return null;
    }
    if (!withinRequestAge(entry.generatedAt, now, reqHeaders)) return null;
    if (reqHeaders.cookie && !entry.publicOrImmutable)
      return null;
    entry.headers.age = String(Math.floor((now - entry.generatedAt) / 1000));
    this._entries.delete(key);
    this._entries.set(key, entry);
    this.hits++;
    this.bytesSaved += entry.size;
    return entry;
  }

  _store(url: string, reqHeaders: Headers, status: number, statusMessage: string | undefined, resHeaders: Headers, body: Buffer, policy: NonNullable<ReturnType<typeof evaluateCacheableResponse>>, requestAt = Date.now(), responseAt = requestAt) {
    const age = parseNonNegativeInt(resHeaders.age ?? '0');
    const date = resHeaders.date ? Date.parse(resHeaders.date) : responseAt;
    if (age === null || !Number.isFinite(date)) return null;
    // RFC 9111 §4.2.3: apparent age and corrected Age are alternatives, not additive.
    const generatedAt = Math.min(date, requestAt - age * 1000, responseAt);
    const expiresAt = generatedAt + policy.ttlSeconds * 1000;
    if (Date.now() >= expiresAt) return null;
    const size = body.length;
    if (size > MAX_ENTRY_BYTES)
      return null;
    const key = buildCacheKey(url, reqHeaders['accept-encoding'], policy.varyAcceptEncoding);
    const previous = this._entries.get(key);
    if (previous) {
      this._totalBytes -= previous.size;
      this._entries.delete(key);
    }
    while (this._totalBytes + size > this._maxBytes && this._entries.size > 0) {
      const oldestKey = this._entries.keys().next().value!;
      const oldest = this._entries.get(oldestKey);
      this._entries.delete(oldestKey);
      this._totalBytes -= oldest!.size;
    }
    const cleanHeaders = stripHopByHopHeaders(resHeaders, CACHE_HEADER_EXCLUSIONS);
    cleanHeaders['content-length'] = String(size);
    cleanHeaders.age = String(Math.floor((Date.now() - generatedAt) / 1000));
    const script = process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' && process.env.MILLWRIGHT_PACK_V8CC === '1' &&
      reqHeaders['sec-fetch-dest'] === 'script' && reqHeaders['sec-fetch-mode'] === 'no-cors' &&
      !resHeaders['content-encoding'] && !resHeaders['cross-origin-resource-policy'] &&
      parseCacheControl(resHeaders['cache-control']).has('public') &&
      /^(?:application|text)\/javascript(?:;|$)/i.test(String(resHeaders['content-type'])) ? new URL(url) : null;
    const classic = script && !script.search && HASHED_CLASSIC.test(script.pathname) &&
      (!reqHeaders.cookie || pinnedDigest(script)) ? script : null;
    const loader = !!classic && !!process.env.MILLWRIGHT_PACK_LOADER_SHA256 &&
      require('node:crypto').createHash('sha256').update(body).digest('hex') === process.env.MILLWRIGHT_PACK_LOADER_SHA256;
    const entry = {
      loader,
      classic: classic && !loader && !/\b(?:Worker|SharedWorker|currentScript)\b|\bimport\s*[.(\/]/.test(body.toString('utf8')) ? classic : null,
      moduleUrl: shareableModule(url, reqHeaders, resHeaders, body),
      status,
      statusMessage: statusMessage || undefined,
      headers: cleanHeaders,
      body,
      size,
      generatedAt, expiresAt,
      publicOrImmutable: policy.publicOrImmutable,
    };
    this._entries.set(key, entry);
    this._totalBytes += size;
    return entry;
  }

  registerSyntheticOrigin(syntheticHost: string, realHost: string) {
    this._router.register(syntheticHost, realHost);
  }

  _mapModules(body: Buffer, syn: NonNullable<import('./syntheticOriginRouter').Route>) {
    const html = body.toString('utf8');
    if (process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' && html.includes('public/build/') &&
        !/content-security-policy|<base\b(?! href="\/")/i.test(html)) {
      const paths = this._classicPaths(syn);
      if (paths.size) {
        const mapped = html.replace(/(<script\s+(?:nonce="[^"]*"\s+)?src=")\/?(public\/build\/[\w.-]+\.js)"(?=\s*(?:type="text\/javascript"\s*)?(?:defer\s*)?>)/g,
          (tag, prefix: string, path: string) => paths.has('/' + path) ? `${prefix}${this._assetOrigin(syn)}/${path}"` : tag);
        if (mapped !== html) return Buffer.from(mapped);
      }
    }
    if (!html.includes('<head>') || !html.includes('<script type="module" crossorigin src="/assets/') ||
        /<base\b|importmap|content-security-policy/i.test(html)) return body;
    const paths = new Set<string>();
    for (const entry of this._entries.values()) {
      if (entry.moduleUrl?.origin === syn.realOrigin && entry.expiresAt > Date.now())
        paths.add(entry.moduleUrl.pathname);
    }
    if (!paths.size) return body;
    const origin = this._assetOrigin(syn);
    const imports: Record<string, string> = { [`${origin}/`]: '/' };
    for (const path of paths) {
      imports[path] = origin + path;
      imports[origin + path] = origin + path;
    }
    const mapped = html.replace(/(<(?:script type="module" crossorigin src|link rel="modulepreload" crossorigin href)=")(\/assets\/[\w.-]+\.js)(">)/g,
      (_, start: string, path: string, end: string) => start + (imports[path] || path) + end);
    return Buffer.from(mapped.replace('<head>', `<head><script type="importmap">${JSON.stringify({ imports })}</script>`));
  }

  _classicPaths(syn: NonNullable<import('./syntheticOriginRouter').Route>) {
    const paths = new Set<string>();
    for (const entry of this._entries.values()) {
      if (entry.classic?.origin === syn.realOrigin && entry.expiresAt > Date.now())
        paths.add(entry.classic.pathname);
    }
    return paths;
  }

  _assetOrigin(syn: NonNullable<import('./syntheticOriginRouter').Route>) {
    let host = this._moduleHosts.get(syn.realOrigin);
    if (!host) {
      host = `assets-${require('node:crypto').randomUUID()}.localhost`;
      this._moduleHosts.set(syn.realOrigin, host);
      this._router.register(host, syn.realOrigin);
    }
    return `${new URL(syn.realOrigin).protocol}//${host}`;
  }

  unregisterSyntheticOrigin(syntheticHost: string) {
    this._router.unregister(syntheticHost);
  }

  configurePackRouter(packConfig: import('./configLoader').PackConfig) {
    this._router.configure(packConfig);
  }

  getRouterDiagnostics() {
    return this._router.getDiagnostics();
  }

  stats() {
    return {
      hits: this.hits,
      misses: this.misses,
      bypassed: this.bypassed,
      tunnels: this.tunnels,
      entries: this._entries.size,
      cachedBytes: this._totalBytes,
      bytesSaved: this.bytesSaved,
      port: this._port,
    };
  }

  url() {
    return this._port ? `http://127.0.0.1:${this._port}` : null;
  }

  _createAgent() {
    return new http.Agent({
      keepAlive: true,
      maxSockets: 512,
      maxFreeSockets: 64,
      keepAliveMsecs: 15000,
    });
  }

  // @provenance rule: rule_mw_proxy_loopback_bind
  async ensureStarted() {
    if (this === sharedAssetProxy && process.env.MILLWRIGHT_ASSET_CACHE === '1' && process.env.MILLWRIGHT_V8_CODE_CACHE !== '1')
      this.enablePinnedOrigin(process.env.MILLWRIGHT_HTTPS_CACHE_ORIGIN);
    if (this._port)
      return this.url()!;
    if (this._startPromise)
      return this._startPromise;

    if (!this._agent) {
      this._agent = this._createAgent();
    }

    this._startPromise = new Promise((resolve, reject) => {
      const server = http.createServer((clientReq, clientRes) => {
        this._handleHttpRequest(clientReq, clientRes);
      });

      server.on('connect', (req, clientSocket, head) => {
        this._handleConnect(req, clientSocket, head);
      });

      server.on('connection', (socket) => {
        this._activeSockets.add(socket);
        socket.on('close', () => this._activeSockets.delete(socket));
      });

      server.on('error', (err) => {
        if (!this._port) {
          this._startPromise = null;
          reject(err);
        }
      });

      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('Asset proxy has no TCP address'));
          return;
        }
        this._server = server;
        this._port = address.port;
        server.unref();
        resolve(this.url()!);
      });
    });

    return this._startPromise;
  }

  async close() {
    if (this._startPromise && !this._server) await this._startPromise.catch(() => {});
    for (const fail of this._requests) fail(new Error('Proxy closed'));
    this._inflight.clear();
    this._entries.clear();
    this._totalBytes = 0;
    for (const host of this._moduleHosts.values()) this._router.unregister(host);
    this._moduleHosts.clear();
    for (const pool of this._h2.values()) pool.close();
    this._h2.clear();
    this._startPromise = null;
    this._port = 0;
    const server = this._server;
    this._server = null;
    if (this._agent) {
      this._agent.destroy();
      this._agent = null;
    }
    for (const s of this._activeSockets) {
      try { s.destroy(); } catch {}
    }
    this._activeSockets.clear();
    if (server) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }

  _isSelfLoop(host: string, port: number) {
    const h = String(host || '').toLowerCase();
    return port === this._port && (h === '127.0.0.1' || h === 'localhost' || h === '::1');
  }

  enablePinnedOrigin(origin: string | undefined) {
    if (!origin || this.origin?.origin === origin) return;
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || parsed.origin !== origin)
      throw new Error('MILLWRIGHT_HTTPS_CACHE_ORIGIN must be an exact HTTPS origin');
    this.identity = localIdentity(parsed.hostname.replace(/^\[|\]$/g, ''));
    this.origin = parsed;
  }

  launchPin() {
    if (process.env.MILLWRIGHT_PACK_RENDERERS === '1')
      this.packedIdentity ??= localIdentity('*.localhost');
    return [this.identity?.pin, this.packedIdentity?.pin].filter(Boolean).join(',');
  }

  // @provenance rule: rule_mw_proxy_https_passthrough

  /** @function _handleConnect */
  _handleConnect(req: http.IncomingMessage, clientSocket: import('node:stream').Duplex, head: Buffer) {
    const target = parseConnectTarget(req.url);
    if (!target || this._isSelfLoop(target.host, target.port)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    const authority = target.port === 443 ? target.host : `${target.host}:${target.port}`;
    const route = this._router.resolve(authority);
    const packed = route?.syntheticOrigin === `https://${authority}` && this.packedIdentity;
    const pinned = this.origin && req.url === `${this.origin.hostname}:${this.origin.port || 443}`;
    if (packed || pinned) {
      const identity = packed || this.identity;
      if (!identity) return clientSocket.destroy();
      clientSocket.on('error', () => clientSocket.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) clientSocket.unshift(head);
      const secure = new tls.TLSSocket(clientSocket, { isServer: true, secureContext: identity.context });
      secure.on('error', () => secure.destroy());
      Object.assign(secure, {
        proxyOrigin: packed ? new URL(route.syntheticOrigin) : this.origin,
        packedRoute: packed ? route : null,
      });
      this._tlsHttp ??= http.createServer((req, res) => this._handleHttpRequest(req, res,  (req.socket as ProxySocket).proxyOrigin));
      this._tlsHttp.emit('connection', secure);
      return;
    }
    if (this.resetToken) return clientSocket.destroy();
    this.tunnels++;
    const upstream = net.connect({ host: target.host, port: target.port });
    this._activeSockets.add(upstream);
    upstream.on('close', () => this._activeSockets.delete(upstream));

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    let established = false;
    upstream.on('connect', () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      established = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0)
        upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on('error', () => {
      if (!established && !clientSocket.destroyed) {
        try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
      }
      cleanup();
    });
    clientSocket.on('error', cleanup);
    clientSocket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  }

  _handleHttpRequest(clientReq: http.IncomingMessage, clientRes: http.ServerResponse, secureOrigin?: URL) {
    let parsed;
    try {
      const rawUrl = clientReq.url || '';
      if (secureOrigin) {
        if (!rawUrl.startsWith('/') || clientReq.headers.host !== secureOrigin.host)
          throw new Error('Unexpected CONNECT authority');
        parsed = new URL(secureOrigin.origin + rawUrl);
      } else if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
        parsed = new URL(rawUrl);
      } else if (clientReq.headers.host) {
        parsed = new URL(rawUrl, `http://${clientReq.headers.host}`);
      } else {
        clientRes.writeHead(400);
        clientRes.end('Bad proxy request');
        return;
      }
    } catch {
      clientRes.writeHead(400);
      clientRes.end('Invalid proxy URL');
      return;
    }

    if (parsed.protocol !== (secureOrigin ? 'https:' : 'http:')) {
      clientRes.writeHead(501);
      clientRes.end('Unsupported proxy protocol');
      return;
    }

    const syn = this._router.resolve(parsed.host);
    if ((secureOrigin && (syn ?? null) !==  (clientReq.socket as ProxySocket).packedRoute) || (syn && syn.syntheticOrigin !== parsed.origin)) {
      clientRes.writeHead(421);
      clientRes.end();
      return;
    }
    if (syn && this._moduleHosts.get(syn.realOrigin) === syn.syntheticHost) {
      const classic = HASHED_CLASSIC.test(parsed.pathname) && clientReq.headers['sec-fetch-mode'] === 'no-cors';
      const caller = classic ? clientReq.headers.referer?.split('/').slice(0, 3).join('/') : clientReq.headers.origin;
      const source = this._router.resolve(String(caller || '').split('/')[2]);
      const entry = source?.realOrigin === syn.realOrigin && source.syntheticOrigin === caller &&
        !clientReq.headers.cookie && clientReq.headers['sec-fetch-dest'] === 'script' &&
        (classic || clientReq.headers['sec-fetch-mode'] === 'cors') && !parsed.search &&
        isEligibleRequest(clientReq.method, parsed.href, clientReq.headers, !!secureOrigin) &&
        this._lookup(syn.realOrigin + parsed.pathname, clientReq.headers);
      if (!entry || !(classic ? entry.classic : entry.moduleUrl)) return void clientRes.writeHead(403).end();
      clientRes.writeHead(200, { ...entry.headers, 'access-control-allow-origin': '*' });
      clientRes.end(entry.body);
      return;
    }
    const targetHost = syn
      ? syn.realHostname
      : (parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname);
    const targetPort = syn ? syn.realPort : (parsed.port ? Number(parsed.port) : secureOrigin ? 443 : 80);
    if (this._isSelfLoop(targetHost, targetPort)) {
      clientRes.writeHead(400);
      clientRes.end('Proxy loop rejected');
      return;
    }

    const cacheKeyUrl = this._router.getCacheKeyUrl(parsed, syn);
    const cacheEnabled = process.env.MILLWRIGHT_ASSET_CACHE === '1' || (!syn && !this.slotCache);
    const eligible = cacheEnabled && isEligibleRequest(clientReq.method, cacheKeyUrl, clientReq.headers, !!secureOrigin);

    if (!eligible) {
      this.bypassed++;
      this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, false, null, syn);
      return;
    }

    const cache = this.slotCache || this;
    const cached = cache._lookup(cacheKeyUrl, clientReq.headers);
    if (cached) {
      if (syn?.mode === 'rewrite' && cached.loader && clientReq.headers['sec-fetch-dest'] === 'script' &&
          clientReq.headers['sec-fetch-mode'] === 'no-cors') {
        const paths = [...this._classicPaths(syn)];
        const origin = this._assetOrigin(syn);
        const body = Buffer.from(cached.body.toString('utf8').replace('d.src=a', () =>
          `d.src=(${JSON.stringify(paths)}.includes("/"+a.replace(/^\\//,""))?${JSON.stringify(origin + '/')}+a.replace(/^\\//,""):a)`));
        clientRes.writeHead(200, { ...cached.headers, 'cache-control': 'no-store', 'content-length': body.length });
        return void clientRes.end(body);
      }
      clientRes.writeHead(cached.status, cached.statusMessage, this._router.rewriteResponseHeadersObj(cached.headers, syn));
      clientRes.end(cached.body);
      return;
    }

    const canCoalesce = !clientReq.headers.cookie;
    const inflightKey = canCoalesce ? buildCacheKey(cacheKeyUrl, clientReq.headers['accept-encoding'], true) : '';
    const inflight = canCoalesce && cache._inflight.get(inflightKey);
    if (inflight) {
      inflight.then((entry) => {
        if (clientRes.writableEnded || clientRes.destroyed)
          return;
        if (entry === false) { clientRes.destroy(); return; }
        const now = Date.now();
        if (entry && now < entry.expiresAt && withinRequestAge(entry.generatedAt, now, clientReq.headers)) {
          entry.headers.age = String(Math.floor((now - entry.generatedAt) / 1000));
          cache.hits++;
          cache.bytesSaved += entry.size;
          clientRes.writeHead(entry.status, entry.statusMessage, this._router.rewriteResponseHeadersObj(entry.headers, syn));
          clientRes.end(entry.body);
          return;
        }
        this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, false, null, syn);
      });
      return;
    }

    cache.misses++;
    let resolveInflight: SettleCache | null = null;
    if (canCoalesce) {
      const p: Promise<CacheResult> = new Promise(resolve => {
        let settled = false;
        resolveInflight = val => {
          if (settled) return;
          settled = true;
          if (cache._inflight.get(inflightKey) === p) cache._inflight.delete(inflightKey);
          resolve(val);
        };
      });
      cache._inflight.set(inflightKey, p);
    }

    this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, true, resolveInflight, syn);
  }

  // @provenance rule: rule_mw_packed_digest
  // @provenance rule: rule_mw_upstream_h2
  // @provenance rule: rule_mw_cache_abort

  /** @function _streamForward */
  _streamForward(parsed: URL, canonicalUrl: string, targetHost: string, targetPort: number, clientReq: http.IncomingMessage, clientRes: http.ServerResponse, tryCache: boolean, resolveInflight: SettleCache | null, syn: import('./syntheticOriginRouter').Route) {
    const baseReqHeaders = stripHopByHopHeaders(clientReq.headers);
    let reqHeaders;
    if (syn) {
      const prepared = this._router.prepareUpstreamHeaders(syn, baseReqHeaders, parsed.pathname);
      reqHeaders = prepared.headers;
      if (process.env.MILLWRIGHT_PACK_V8CC === '1' && syn.mode === 'rewrite' && (HASHED_MODULE.test(parsed.pathname) || HASHED_CLASSIC.test(parsed.pathname)))
        reqHeaders['accept-encoding'] = 'identity';
    } else {
      reqHeaders = baseReqHeaders;
      reqHeaders.host = parsed.host;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const metrics = transport === https ? upstreamStats : null;
    const start = metrics ? performance.now() : 0;
    const requestAt = Date.now();
    const cache = this.slotCache || this;
    let request: http.ClientRequest | undefined;
    let response: import('./upstreamH2').Response | undefined;
    let finished = false;
    const cleanup = () => {
      finished = true;
      clearTimeout(deadline);
      this._requests.delete(fail);
      cache._requests.delete(fail);
      clientRes.off('close', disconnected);
      clientReq.off('aborted', disconnected);
    };
    const fail = (err: unknown) => {
      if (finished) return;
      cleanup();
      metrics?.error(err);
      resolveInflight?.(false);
      request?.destroy();
      response?.destroy();
      if (!clientRes.destroyed) clientRes.destroy();
    };
    const disconnected = () => fail(new Error('Client disconnected'));
    const deadline = setTimeout(() => fail(new Error('Upstream deadline exceeded')), 30000);
    deadline.unref();
    this._requests.add(fail);
    cache._requests.add(fail);
    clientRes.once('close', disconnected);
    clientReq.once('aborted', disconnected);
    const respond = (upstreamRes: import('./upstreamH2').Response) => {
        if (finished) return void upstreamRes.destroy();
        response = upstreamRes;
        const responseAt = Date.now();
        upstreamRes.once('error', fail);
        upstreamRes.once('aborted', () => fail(new Error('Upstream aborted')));
        upstreamRes.once('close', () => { if (!finished) fail(new Error('Upstream closed')); });
        upstreamRes.once('end', () => { if (!finished) cleanup(); });
        const write = (chunk: Buffer) => {
          if (!clientRes.write(chunk)) {
            upstreamRes.pause();
            clientRes.once('drain', () => upstreamRes.resume());
          }
        };
        const status = upstreamRes.statusCode || 502;
        metrics?.response(clientReq.method, status, start);
        const statusMessage = upstreamRes.statusMessage;

        let policy = tryCache ? evaluateCacheableResponse(status, upstreamRes.headers, clientReq.headers) : null;
        const digest = syn?.mode === 'rewrite' && process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' &&
          clientReq.headers['sec-fetch-dest'] === 'script' && process.env.MILLWRIGHT_PACK_MANIFEST && pinnedDigest(new URL(canonicalUrl));
        if (policy && !digest && (parsed.protocol === 'https:' || (syn && process.env.MILLWRIGHT_PACK_V8CC === '1')) &&
            !parseCacheControl(upstreamRes.headers['cache-control']).has('immutable'))
          policy = null;
        if (this.slotCache && !this.retainResponse(clientReq, upstreamRes, canonicalUrl))
          policy = null;
        const contentLength = parseNonNegativeInt(String(upstreamRes.headers['content-length'] || ''));
        const tooLarge = contentLength !== null && contentLength > MAX_ENTRY_BYTES;

        if (!policy || tooLarge) {
          if (resolveInflight) resolveInflight(null);
          if (tryCache) this.bypassed++;

          if (this._router.shouldInspectBody(syn, status, upstreamRes.headers, false, parsed.pathname)) {
            const chunks: Buffer[] = [];
            let total = 0;
            let overflowed = false;
            const rawBase = Array.isArray(upstreamRes.rawHeaders) && upstreamRes.rawHeaders.length > 0
              ? this._router.rewriteResponseRawHeaders(stripHopByHopRawHeaders(upstreamRes.rawHeaders), syn)
              : null;
            const objBase = this._router.rewriteResponseHeadersObj(stripHopByHopHeaders(upstreamRes.headers), syn);

            upstreamRes.on('data', (chunk: Buffer) => {
              if (overflowed) {
                write(chunk);
                return;
              }
              total += chunk.length;
              if (total > MAX_REWRITE_BODY_BYTES) {
                overflowed = true;
                if (!clientRes.headersSent)
                  clientRes.writeHead(status, statusMessage, rawBase || objBase);
                write(Buffer.concat([...chunks, chunk], total));
                chunks.length = 0;
                return;
              }
              chunks.push(chunk);
            });
            upstreamRes.on('end', () => {
              if (upstreamRes.destroyed) return;
              if (overflowed) {
                clientRes.end();
                return;
              }
              const rawBody = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
              const rewritten = this._router.rewriteDynamicBody(rawBody, syn);
              const body = syn && process.env.MILLWRIGHT_PACK_V8CC === '1' && status === 200 &&
                clientReq.headers['sec-fetch-dest'] === 'document' && !upstreamRes.headers['content-security-policy'] &&
                /^text\/html(?:;|$)/i.test(String(upstreamRes.headers['content-type']))
                ? this._mapModules(rewritten.body, syn) : rewritten.body;
              const changed = rewritten.changed || body !== rewritten.body;
              if (!clientRes.writableEnded && !clientRes.destroyed) {
                if (!clientRes.headersSent) {
                  if (changed) {
                    const updatedHeaders = { ...objBase, 'content-length': String(body.length) };
                    clientRes.writeHead(status, statusMessage, updatedHeaders);
                  } else {
                    clientRes.writeHead(status, statusMessage, rawBase || objBase);
                  }
                }
                clientRes.end(body);
              }
            });
            return;
          }

          const outHeaders = Array.isArray(upstreamRes.rawHeaders) && upstreamRes.rawHeaders.length > 0
            ? this._router.rewriteResponseRawHeaders(stripHopByHopRawHeaders(upstreamRes.rawHeaders), syn)
            : this._router.rewriteResponseHeadersObj(stripHopByHopHeaders(upstreamRes.headers), syn);
          if (!clientRes.headersSent)
            clientRes.writeHead(status, statusMessage, outHeaders);
          upstreamRes.pipe(clientRes);
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        let overflowed = false;

        upstreamRes.on('data', (chunk: Buffer) => {
          if (overflowed) {
            write(chunk);
            return;
          }
          total += chunk.length;
          if (total > MAX_ENTRY_BYTES) {
            overflowed = true;
            if (resolveInflight) resolveInflight(null);
            const outHeaders = Array.isArray(upstreamRes.rawHeaders) && upstreamRes.rawHeaders.length > 0
              ? this._router.rewriteResponseRawHeaders(stripHopByHopRawHeaders(upstreamRes.rawHeaders), syn)
              : this._router.rewriteResponseHeadersObj(stripHopByHopHeaders(upstreamRes.headers), syn);
            if (!clientRes.headersSent)
              clientRes.writeHead(status, statusMessage, outHeaders);
            write(Buffer.concat([...chunks, chunk], total));
            chunks.length = 0;
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on('end', () => {
          if (upstreamRes.destroyed) return;
          if (overflowed) {
            clientRes.end();
            return;
          }
          const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
          const entry = digest && require('node:crypto').createHash('sha256').update(body).digest('hex') !== digest
            ? null : (this.slotCache || this)._store(canonicalUrl, clientReq.headers, status, statusMessage, upstreamRes.headers, body, policy, requestAt, responseAt);
          if (resolveInflight) resolveInflight(entry);
          if (!clientRes.writableEnded && !clientRes.destroyed) {
            const rawOut = entry ? entry.headers : stripHopByHopHeaders(upstreamRes.headers);
            const outHeaders = this._router.rewriteResponseHeadersObj(rawOut, syn);
            if (!clientRes.headersSent)
              clientRes.writeHead(status, statusMessage, outHeaders);
            clientRes.end(body);
          }
        });
    };
    const path = parsed.pathname + parsed.search;
    const fallback = () => {
      if (finished) return;
      const upstreamReq = request = transport.request({
        hostname: targetHost, port: targetPort, method: clientReq.method, path,
        headers: reqHeaders, agent: transport === https ? https.globalAgent : this._agent ?? false,
      }, respond);
      if (metrics) upstreamReq.once('socket', socket => {
        metrics.socket(socket);
        metrics.request('h1', upstreamReq.reusedSocket);
      });
      upstreamReq.on('error', fail);
      clientReq.pipe(upstreamReq);
    };
    try {
      if (transport !== https || process.env.MILLWRIGHT_UPSTREAM_H2 !== '1' || clientReq.headers.upgrade)
        return fallback();
      const key = `${targetHost}:${targetPort}`;
      let pool = this._h2.get(key);
      if (!pool) {
        const { OriginPool }: typeof import('./upstreamH2') = require('./upstreamH2');
        pool = new OriginPool(targetHost, targetPort, metrics);
        this._h2.set(key, pool);
      }
      pool.enqueue({ req: clientReq, res: clientRes, headers: reqHeaders, path, respond, fail, fallback });
    } catch (err) {
      fail(err);
    }
  }
}

const sharedAssetProxy = new SharedAssetProxy();

if (process.env.MILLWRIGHT_CACHE_STATS === '1') {
  process.once('exit', () => {
    console.error('[millwright-asset-cache]', JSON.stringify(sharedAssetProxy.stats()));
  });
}

export {
  SharedAssetProxy,
  sharedAssetProxy,
  parseCacheControl,
  isEligibleRequest,
  evaluateCacheableResponse,
  isCacheableResponse,
};
