import { createHash } from 'node:crypto';
import http, { type IncomingHttpHeaders as Headers, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import net, { type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import {
  buildCacheKey,
  evaluateCacheableResponse,
  freshness,
  isCacheableResponse,
  isEligibleRequest,
  parseCacheControl,
  parseNonNegativeInt,
  withinRequestAge,
  type CachePolicy,
} from './cachePolicy.js';
import type { PackConfig } from './configLoader.js';
import { localIdentity, type LocalTlsIdentity } from './localIdentity.js';
import {
  classifyScript,
  HASHED_CLASSIC,
  HASHED_MODULE,
  PackedScripts,
  pinnedDigest,
  type ScriptMetadata,
} from './packedScripts.js';
import {
  bufferResponse,
  CACHE_HEADER_EXCLUSIONS,
  responseHeaders,
  stripHopByHopHeaders,
} from './proxyResponse.js';
import {
  SyntheticOriginRouter,
  MAX_REWRITE_BODY_BYTES,
  upstreamHostname,
  upstreamPort,
  type OriginRoute,
  type Route,
} from './syntheticOriginRouter.js';
import * as H2 from './upstreamH2.js';
import * as UpstreamStats from './upstreamStats.js';

interface Tunnel {
  proxyOrigin: URL;
  packedRoute: Route;
}

export interface CacheStats {
  hits: number;
  misses: number;
  bypassed: number;
  tunnels: number;
  entries: number;
  cachedBytes: number;
  bytesSaved: number;
  port: number;
}

interface CacheEntry extends ScriptMetadata {
  status: number;
  statusMessage?: string;
  headers: OutgoingHttpHeaders;
  body: Buffer;
  size: number;
  generatedAt: number;
  expiresAt: number;
  publicOrImmutable: boolean;
}

type CacheResult = CacheEntry | null | false;
type SettleCache = (entry: CacheResult) => void;

const upstreamStats: typeof UpstreamStats | null =
  process.env.MILLWRIGHT_UPSTREAM_STATS === '1' ? UpstreamStats : null;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

function parseConnectTarget(authority: string | undefined) {
  if (!authority) {
    return null;
  }
  let host;
  let portStr;
  if (authority.startsWith('[')) {
    const idx = authority.lastIndexOf(']:');
    if (idx === -1) {
      return null;
    }
    host = authority.slice(1, idx);
    portStr = authority.slice(idx + 2);
  } else {
    const idx = authority.lastIndexOf(':');
    if (idx === -1) {
      return null;
    }
    host = authority.slice(0, idx);
    portStr = authority.slice(idx + 1);
  }
  const port = parseNonNegativeInt(portStr);
  if (!host || !port || port > 65535) {
    return null;
  }
  return { host, port };
}

class SharedAssetProxy {
  private readonly tunnelsBySocket = new WeakMap<Socket, Tunnel>();
  private readonly _h2 = new Map<string, H2.OriginPool>();
  private readonly _entries = new Map<string, CacheEntry>();
  private readonly _inflight = new Map<string, Promise<CacheResult>>();
  private readonly _requests = new Set<(err: unknown) => void>();
  private readonly _activeSockets = new Set<Duplex>();
  private readonly _router = new SyntheticOriginRouter();
  private readonly scripts = new PackedScripts(this._router, this._entries);
  private _totalBytes = 0;
  private _server: http.Server | null = null;
  private _port = 0;
  private _startPromise: Promise<string> | null = null;
  private _agent: http.Agent | null = this._createAgent();
  private _tlsHttp?: http.Server;
  private packedIdentity?: LocalTlsIdentity;
  private hits = 0;
  private misses = 0;
  private bypassed = 0;
  private tunnels = 0;
  private bytesSaved = 0;
  protected slotCache?: SharedAssetProxy;
  identity?: LocalTlsIdentity;
  origin?: URL;
  resetToken: string | null = null;

  constructor(private readonly _maxBytes = MAX_TOTAL_BYTES) {}

  protected retainResponse?(req: http.IncomingMessage, res: H2.Response, url: string): boolean;

  _lookup(url: string, reqHeaders: Headers) {
    const now = Date.now();
    return (
      this._lookupKey(url, reqHeaders, now) ??
      this._lookupKey(buildCacheKey(url, reqHeaders['accept-encoding'], true), reqHeaders, now)
    );
  }

  private _lookupKey(key: string, reqHeaders: Headers, now: number): CacheEntry | null {
    const entry = this._entries.get(key);
    if (!entry) {
      return null;
    }
    if (now >= entry.expiresAt) {
      this._entries.delete(key);
      this._totalBytes -= entry.size;
      return null;
    }
    if (!withinRequestAge(entry.generatedAt, now, reqHeaders)) {
      return null;
    }
    if (reqHeaders.cookie && !entry.publicOrImmutable) {
      return null;
    }
    entry.headers.age = String(Math.floor((now - entry.generatedAt) / 1000));
    this._entries.delete(key);
    this._entries.set(key, entry);
    this.hits++;
    this.bytesSaved += entry.size;
    return entry;
  }

  _store(
    url: string,
    reqHeaders: Headers,
    status: number,
    statusMessage: string | undefined,
    resHeaders: Headers,
    body: Buffer,
    policy: CachePolicy,
    requestAt = Date.now(),
    responseAt = requestAt,
  ): CacheEntry | null {
    const lifetime = freshness(resHeaders, policy.ttlSeconds, requestAt, responseAt);
    if (!lifetime) {
      return null;
    }
    const { generatedAt, expiresAt } = lifetime;
    const size = body.length;
    if (size > MAX_ENTRY_BYTES) {
      return null;
    }
    const key = buildCacheKey(url, reqHeaders['accept-encoding'], policy.varyAcceptEncoding);
    const previous = this._entries.get(key);
    if (previous) {
      this._totalBytes -= previous.size;
      this._entries.delete(key);
    }
    while (this._totalBytes + size > this._maxBytes && this._entries.size > 0) {
      const [oldestKey, oldest] = this._entries.entries().next().value!;
      this._entries.delete(oldestKey);
      this._totalBytes -= oldest.size;
    }
    const cleanHeaders = stripHopByHopHeaders(resHeaders, CACHE_HEADER_EXCLUSIONS);
    cleanHeaders['content-length'] = String(size);
    cleanHeaders.age = String(Math.floor((Date.now() - generatedAt) / 1000));
    const entry = {
      ...classifyScript(url, reqHeaders, resHeaders, body),
      status,
      statusMessage: statusMessage || undefined,
      headers: cleanHeaders,
      body,
      size,
      generatedAt,
      expiresAt,
      publicOrImmutable: policy.publicOrImmutable,
    };
    this._entries.set(key, entry);
    this._totalBytes += size;
    return entry;
  }

  registerSyntheticOrigin(syntheticHost: string, realHost: string) {
    this._router.register(syntheticHost, realHost);
  }

  unregisterSyntheticOrigin(syntheticHost: string) {
    this._router.unregister(syntheticHost);
  }

  configurePackRouter(packConfig: PackConfig) {
    this._router.configure(packConfig);
  }

  getRouterDiagnostics() {
    return this._router.getDiagnostics();
  }

  stats(): CacheStats {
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

  private _createAgent() {
    return new http.Agent({
      keepAlive: true,
      maxSockets: 512,
      maxFreeSockets: 64,
      keepAliveMsecs: 15000,
    });
  }

  // @provenance rule: rule_mw_proxy_loopback_bind
  async ensureStarted() {
    if (
      this === sharedAssetProxy &&
      process.env.MILLWRIGHT_ASSET_CACHE === '1' &&
      process.env.MILLWRIGHT_V8_CODE_CACHE !== '1'
    ) {
      this.enablePinnedOrigin(process.env.MILLWRIGHT_HTTPS_CACHE_ORIGIN);
    }
    if (this._port) {
      return this.url()!;
    }
    if (this._startPromise) {
      return this._startPromise;
    }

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
    if (this._startPromise && !this._server) {
      await this._startPromise.catch(() => {});
    }
    for (const fail of this._requests) {
      fail(new Error('Proxy closed'));
    }
    this._inflight.clear();
    this._entries.clear();
    this._totalBytes = 0;
    this.scripts.clear();
    for (const pool of this._h2.values()) {
      pool.close();
    }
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
      try {
        s.destroy();
      } catch {
        continue;
      }
    }
    this._activeSockets.clear();
    if (server) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }

  private _isSelfLoop(host: string, port: number) {
    const h = host.toLowerCase();
    return port === this._port && (h === '127.0.0.1' || h === 'localhost' || h === '::1');
  }

  enablePinnedOrigin(origin: string | undefined) {
    if (!origin || this.origin?.origin === origin) {
      return;
    }
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
      throw new Error('MILLWRIGHT_HTTPS_CACHE_ORIGIN must be an exact HTTPS origin');
    }
    this.identity = localIdentity(parsed.hostname.replace(/^\[|\]$/g, ''));
    this.origin = parsed;
  }

  launchPin() {
    if (process.env.MILLWRIGHT_PACK_RENDERERS === '1') {
      this.packedIdentity ??= localIdentity('*.localhost');
    }
    return [this.identity?.pin, this.packedIdentity?.pin].filter(Boolean).join(',');
  }

  // @provenance rule: rule_mw_proxy_https_passthrough

  /** @function _handleConnect */
  private acceptTls(clientSocket: Duplex, head: Buffer, identity: LocalTlsIdentity, tunnel: Tunnel) {
    clientSocket.on('error', () => clientSocket.destroy());
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) {
      clientSocket.unshift(head);
    }
    const secure = new tls.TLSSocket(clientSocket, { isServer: true, secureContext: identity.context });
    secure.on('error', () => secure.destroy());
    this.tunnelsBySocket.set(secure, tunnel);
    this._tlsHttp ??= http.createServer((req, res) => {
      const current = this.tunnelsBySocket.get(req.socket);
      if (!current) {
        return req.socket.destroy();
      }
      this._handleHttpRequest(req, res, current.proxyOrigin);
    });
    this._tlsHttp.emit('connection', secure);
  }
  private pinnedOrigin(authority: string | undefined) {
    if (!this.origin) {
      return;
    }
    if (authority === `${this.origin.hostname}:${this.origin.port || 443}`) {
      return this.origin;
    }
  }
  _handleConnect(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer) {
    const target = parseConnectTarget(req.url);
    if (!target || this._isSelfLoop(target.host, target.port)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    const authority = target.port === 443 ? target.host : `${target.host}:${target.port}`;
    const route = this._router.resolve(authority);
    const packed = route?.syntheticOrigin === `https://${authority}` && this.packedIdentity;
    const pinned = this.pinnedOrigin(req.url);
    if (packed && route) {
      return this.acceptTls(clientSocket, head, packed, {
        proxyOrigin: new URL(route.syntheticOrigin),
        packedRoute: route,
      });
    }
    if (pinned) {
      if (!this.identity) {
        return clientSocket.destroy();
      }
      return this.acceptTls(clientSocket, head, this.identity, { proxyOrigin: pinned, packedRoute: null });
    }
    if (this.resetToken) {
      return clientSocket.destroy();
    }
    this.openTunnel(clientSocket, head, target);
  }
  private openTunnel(clientSocket: Duplex, head: Buffer, target: { host: string; port: number }) {
    this.tunnels++;
    const upstream = net.connect({ host: target.host, port: target.port });
    this._activeSockets.add(upstream);
    upstream.on('close', () => this._activeSockets.delete(upstream));

    const cleanup = () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    };

    let established = false;
    upstream.on('connect', () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      established = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on('error', () => {
      if (!established && !clientSocket.destroyed) {
        try {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        } catch {
          return cleanup();
        }
      }
      cleanup();
    });
    clientSocket.on('error', cleanup);
    clientSocket.on('close', () => {
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    });
    upstream.on('close', () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
  }

  private servePackedScript(req: http.IncomingMessage, res: http.ServerResponse, url: URL, route: OriginRoute) {
    const entry = this.sharedScript(req, url, route);
    if (!entry) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { ...entry.headers, 'access-control-allow-origin': '*' });
    res.end(entry.body);
  }

  private validCaller(headers: Headers, classic: boolean, route: OriginRoute) {
    const caller = classic ? headers.referer?.split('/').slice(0, 3).join('/') : headers.origin;
    const source = this._router.resolve(caller?.split('/')[2]);
    return source?.realOrigin === route.realOrigin && source.syntheticOrigin === caller;
  }
  private sharedScript(req: http.IncomingMessage, url: URL, route: OriginRoute): CacheEntry | null {
    const { headers } = req;
    if (headers.cookie || headers['sec-fetch-dest'] !== 'script' || url.search) {
      return null;
    }
    if (!isEligibleRequest(req.method, url.href, headers, url.protocol === 'https:')) {
      return null;
    }
    const classic = headers['sec-fetch-mode'] === 'no-cors' && HASHED_CLASSIC.test(url.pathname);
    if (!classic && headers['sec-fetch-mode'] !== 'cors') {
      return null;
    }
    if (!this.validCaller(headers, classic, route)) {
      return null;
    }
    const entry = this._lookup(route.realOrigin + url.pathname, headers);
    const kind = classic ? 'classic' : 'moduleUrl';
    return entry?.[kind] ? entry : null;
  }

  private requestUrl(clientReq: http.IncomingMessage, clientRes: http.ServerResponse, secureOrigin?: URL) {
    let parsed;
    try {
      const rawUrl = clientReq.url || '';
      if (secureOrigin) {
        if (!rawUrl.startsWith('/') || clientReq.headers.host !== secureOrigin.host) {
          throw new Error('Unexpected CONNECT authority');
        }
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

    const expectedProtocol = secureOrigin ? 'https:' : 'http:';
    if (parsed.protocol !== expectedProtocol) {
      clientRes.writeHead(501);
      clientRes.end('Unsupported proxy protocol');
      return;
    }
    return parsed;
  }
  _handleHttpRequest(clientReq: http.IncomingMessage, clientRes: http.ServerResponse, secureOrigin?: URL) {
    const parsed = this.requestUrl(clientReq, clientRes, secureOrigin);
    if (!parsed) {
      return;
    }
    const syn = this._router.resolve(parsed.host);
    const mismatchedTunnel = secureOrigin && syn !== this.tunnelsBySocket.get(clientReq.socket)?.packedRoute;
    if (mismatchedTunnel || (syn && syn.syntheticOrigin !== parsed.origin)) {
      clientRes.writeHead(421);
      clientRes.end();
      return;
    }
    if (syn && this.scripts.owns(syn)) {
      this.servePackedScript(clientReq, clientRes, parsed, syn);
      return;
    }

    this.forwardRequest(clientReq, clientRes, parsed, syn);
  }
  private sendCached(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    cached: CacheEntry,
    syn: Route,
  ) {
    if (
      syn?.mode === 'rewrite' &&
      cached.loader &&
      clientReq.headers['sec-fetch-dest'] === 'script' &&
      clientReq.headers['sec-fetch-mode'] === 'no-cors'
    ) {
      const body = this.scripts.rewriteLoader(cached.body, syn);
      clientRes.writeHead(200, { ...cached.headers, 'cache-control': 'no-store', 'content-length': body.length });
      return void clientRes.end(body);
    }
    clientRes.writeHead(
      cached.status,
      cached.statusMessage,
      this._router.rewriteResponseHeadersObj(cached.headers, syn),
    );
    clientRes.end(cached.body);
  }
  private forwardRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    parsed: URL,
    syn: Route,
  ) {
    const targetHost = syn ? syn.realHostname : upstreamHostname(parsed);
    const targetPort = syn ? syn.realPort : upstreamPort(parsed);
    if (this._isSelfLoop(targetHost, targetPort)) {
      clientRes.writeHead(400);
      clientRes.end('Proxy loop rejected');
      return;
    }

    const cacheKeyUrl = this._router.getCacheKeyUrl(parsed, syn);
    const cacheEnabled = process.env.MILLWRIGHT_ASSET_CACHE === '1' || (!syn && !this.slotCache);
    const eligible =
      cacheEnabled &&
      isEligibleRequest(clientReq.method, cacheKeyUrl, clientReq.headers, parsed.protocol === 'https:');

    if (!eligible) {
      this.bypassed++;
      this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, false, null, syn);
      return;
    }

    const cache = this.slotCache || this;
    const cached = cache._lookup(cacheKeyUrl, clientReq.headers);
    if (cached) {
      this.sendCached(clientReq, clientRes, cached, syn);
      return;
    }
    const flight = cache.reserveFetch(cacheKeyUrl, clientReq.headers);
    if (flight instanceof Promise) {
      void flight.then((entry) => {
        if (clientRes.writableEnded || clientRes.destroyed) {
          return;
        }
        if (entry === false) {
          clientRes.destroy();
          return;
        }
        const now = Date.now();
        if (entry && now < entry.expiresAt && withinRequestAge(entry.generatedAt, now, clientReq.headers)) {
          entry.headers.age = String(Math.floor((now - entry.generatedAt) / 1000));
          cache.hits++;
          cache.bytesSaved += entry.size;
          clientRes.writeHead(
            entry.status,
            entry.statusMessage,
            this._router.rewriteResponseHeadersObj(entry.headers, syn),
          );
          clientRes.end(entry.body);
          return;
        }
        this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, false, null, syn);
      });
      return;
    }

    this._streamForward(parsed, cacheKeyUrl, targetHost, targetPort, clientReq, clientRes, true, flight, syn);
  }

  private reserveFetch(url: string, headers: Headers): Promise<CacheResult> | SettleCache | null {
    if (headers.cookie) {
      this.misses++;
      return null;
    }
    const key = buildCacheKey(url, headers['accept-encoding'], true);
    const existing = this._inflight.get(key);
    if (existing) {
      return existing;
    }
    this.misses++;
    let settle!: SettleCache;
    const pending = new Promise<CacheResult>((resolve) => {
      settle = resolve;
    });
    this._inflight.set(key, pending);
    return (result) => {
      if (this._inflight.get(key) === pending) {
        this._inflight.delete(key);
      }
      settle(result);
    };
  }

  private scriptDigest(syn: Route, headers: Headers, canonicalUrl: string) {
    return (
      syn?.mode === 'rewrite' &&
      process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1' &&
      headers['sec-fetch-dest'] === 'script' &&
      process.env.MILLWRIGHT_PACK_MANIFEST &&
      pinnedDigest(new URL(canonicalUrl))
    );
  }
  private isPackedV8(syn: Route): syn is OriginRoute {
    return syn !== null && process.env.MILLWRIGHT_PACK_V8CC === '1';
  }
  private responsePolicy(
    clientReq: http.IncomingMessage,
    upstreamRes: H2.Response,
    parsed: URL,
    canonicalUrl: string,
    syn: Route,
    tryCache: boolean,
    pinned: boolean,
  ) {
    if (this.slotCache && !this.retainResponse?.(clientReq, upstreamRes, canonicalUrl)) {
      return null;
    }
    if (!tryCache) {
      return null;
    }
    const length = parseNonNegativeInt(upstreamRes.headers['content-length']);
    if (length !== null && length > MAX_ENTRY_BYTES) {
      return null;
    }
    const immutableOnly = parsed.protocol === 'https:' || this.isPackedV8(syn);
    if (!pinned && immutableOnly && !parseCacheControl(upstreamRes.headers['cache-control']).has('immutable')) {
      return null;
    }
    return evaluateCacheableResponse(upstreamRes.statusCode ?? 502, upstreamRes.headers, clientReq.headers);
  }
  private rewriteDocument(
    body: Buffer,
    syn: Route,
    status: number,
    clientReq: http.IncomingMessage,
    upstreamRes: H2.Response,
  ) {
    return this.isPackedV8(syn) &&
      status === 200 &&
      clientReq.headers['sec-fetch-dest'] === 'document' &&
      !upstreamRes.headers['content-security-policy'] &&
      /^text\/html(?:;|$)/i.test(String(upstreamRes.headers['content-type']))
      ? this.scripts.rewriteDocument(body, syn)
      : body;
  }
  private serveResponse(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    upstreamRes: H2.Response,
    parsed: URL,
    canonicalUrl: string,
    syn: Route,
    tryCache: boolean,
    resolveInflight: SettleCache | null,
    requestAt: number,
    responseAt: number,
  ) {
    const status = upstreamRes.statusCode || 502;
    const statusMessage = upstreamRes.statusMessage;

    const digest = this.scriptDigest(syn, clientReq.headers, canonicalUrl);
    const policy = this.responsePolicy(
      clientReq,
      upstreamRes,
      parsed,
      canonicalUrl,
      syn,
      tryCache,
      Boolean(digest),
    );
    if (!policy) {
      if (resolveInflight) {
        resolveInflight(null);
      }
      if (tryCache) {
        this.bypassed++;
      }

      const headers = responseHeaders(upstreamRes, this._router, syn);
      if (!this._router.shouldInspectBody(syn, status, upstreamRes.headers, false, parsed.pathname)) {
        if (!clientRes.headersSent) {
          clientRes.writeHead(status, statusMessage, headers);
        }
        upstreamRes.pipe(clientRes);
        return;
      }
      bufferResponse(
        upstreamRes,
        clientRes,
        MAX_REWRITE_BODY_BYTES,
        () => {
          if (!clientRes.headersSent) {
            clientRes.writeHead(status, statusMessage, headers);
          }
        },
        (rawBody) => {
          if (clientRes.writableEnded || clientRes.destroyed) {
            return;
          }
          const rewritten = this._router.rewriteDynamicBody(rawBody, syn);
          const body = this.rewriteDocument(rewritten.body, syn, status, clientReq, upstreamRes);
          const changed = rewritten.changed || body !== rewritten.body;
          if (!clientRes.headersSent) {
            if (changed) {
              const updated = this._router.rewriteResponseHeadersObj(
                stripHopByHopHeaders(upstreamRes.headers),
                syn,
              );
              clientRes.writeHead(status, statusMessage, { ...updated, 'content-length': String(body.length) });
            } else {
              clientRes.writeHead(status, statusMessage, headers);
            }
          }
          clientRes.end(body);
        },
      );
      return;
    }

    bufferResponse(
      upstreamRes,
      clientRes,
      MAX_ENTRY_BYTES,
      () => {
        resolveInflight?.(null);
        if (!clientRes.headersSent) {
          clientRes.writeHead(status, statusMessage, responseHeaders(upstreamRes, this._router, syn));
        }
      },
      (body) => {
        const digestMismatch = digest && createHash('sha256').update(body).digest('hex') !== digest;
        const entry = digestMismatch
          ? null
          : (this.slotCache || this)._store(
              canonicalUrl,
              clientReq.headers,
              status,
              statusMessage,
              upstreamRes.headers,
              body,
              policy,
              requestAt,
              responseAt,
            );
        if (resolveInflight) {
          resolveInflight(entry);
        }
        if (!clientRes.writableEnded && !clientRes.destroyed) {
          const rawOut = entry ? entry.headers : stripHopByHopHeaders(upstreamRes.headers);
          const outHeaders = this._router.rewriteResponseHeadersObj(rawOut, syn);
          if (!clientRes.headersSent) {
            clientRes.writeHead(status, statusMessage, outHeaders);
          }
          clientRes.end(body);
        }
      },
    );
  }

  private upstreamHeaders(clientReq: http.IncomingMessage, parsed: URL, syn: Route) {
    const baseReqHeaders = stripHopByHopHeaders(clientReq.headers);
    let reqHeaders;
    if (syn) {
      const prepared = this._router.prepareUpstreamHeaders(syn, baseReqHeaders, parsed.pathname);
      reqHeaders = prepared.headers;
      if (
        process.env.MILLWRIGHT_PACK_V8CC === '1' &&
        syn.mode === 'rewrite' &&
        (HASHED_MODULE.test(parsed.pathname) || HASHED_CLASSIC.test(parsed.pathname))
      ) {
        reqHeaders['accept-encoding'] = 'identity';
      }
    } else {
      reqHeaders = baseReqHeaders;
      reqHeaders.host = parsed.host;
    }
    return reqHeaders;
  }
  // @provenance rule: rule_mw_packed_digest
  // @provenance rule: rule_mw_upstream_h2
  // @provenance rule: rule_mw_cache_abort

  /** @function _streamForward */
  _streamForward(
    parsed: URL,
    canonicalUrl: string,
    targetHost: string,
    targetPort: number,
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    tryCache: boolean,
    resolveInflight: SettleCache | null,
    syn: Route,
  ) {
    const reqHeaders = this.upstreamHeaders(clientReq, parsed, syn);

    const transport = parsed.protocol === 'https:' ? https : http;
    const metrics = transport === https ? upstreamStats : null;
    const start = metrics ? performance.now() : 0;
    const requestAt = Date.now();
    const cache = this.slotCache || this;
    let request: http.ClientRequest | undefined;
    let response: H2.Response | undefined;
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
      if (finished) {
        return;
      }
      cleanup();
      metrics?.error(err);
      resolveInflight?.(false);
      request?.destroy();
      response?.destroy();
      if (!clientRes.destroyed) {
        clientRes.destroy();
      }
    };
    const disconnected = () => fail(new Error('Client disconnected'));
    const deadline = setTimeout(() => fail(new Error('Upstream deadline exceeded')), 30000);
    deadline.unref();
    this._requests.add(fail);
    cache._requests.add(fail);
    clientRes.once('close', disconnected);
    clientReq.once('aborted', disconnected);
    const respond = (upstreamRes: H2.Response) => {
      if (finished) {
        return void upstreamRes.destroy();
      }
      response = upstreamRes;
      const responseAt = Date.now();
      upstreamRes.once('error', fail);
      upstreamRes.once('aborted', () => fail(new Error('Upstream aborted')));
      upstreamRes.once('close', () => {
        if (!finished) {
          fail(new Error('Upstream closed'));
        }
      });
      upstreamRes.once('end', () => {
        if (!finished) {
          cleanup();
        }
      });
      const status = upstreamRes.statusCode || 502;
      metrics?.response(clientReq.method, status, start);
      this.serveResponse(
        clientReq,
        clientRes,
        upstreamRes,
        parsed,
        canonicalUrl,
        syn,
        tryCache,
        resolveInflight,
        requestAt,
        responseAt,
      );
    };
    const path = parsed.pathname + parsed.search;
    const fallback = () => {
      if (finished) {
        return;
      }
      const upstreamReq = (request = transport.request(
        {
          hostname: targetHost,
          port: targetPort,
          method: clientReq.method,
          path,
          headers: reqHeaders,
          agent: transport === https ? https.globalAgent : (this._agent ?? false),
        },
        respond,
      ));
      if (metrics) {
        upstreamReq.once('socket', (socket) => {
          metrics.socket(socket);
          metrics.request('h1', upstreamReq.reusedSocket);
        });
      }
      upstreamReq.on('error', fail);
      clientReq.pipe(upstreamReq);
    };
    try {
      if (transport !== https || process.env.MILLWRIGHT_UPSTREAM_H2 !== '1' || clientReq.headers.upgrade) {
        return fallback();
      }
      const key = `${targetHost}:${targetPort}`;
      let pool = this._h2.get(key);
      if (!pool) {
        pool = new H2.OriginPool(targetHost, targetPort, metrics);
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
