'use strict';

const { execFileSync } = require('node:child_process');
const { randomUUID, X509Certificate, createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { SharedAssetProxy, parseCacheControl, isEligibleRequest, isCacheableResponse } = require('./assetCache.js');

// Isolate the immutable-only store from the ordinary max-age asset cache.
const immutableCache = new SharedAssetProxy();
let identity;

function localIdentity(hostname) {
  if (identity?.hostname === hostname) return identity;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-tls-'));
  try {
    const issue = (...args) => execFileSync('openssl', [
      'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', ...args,
    ], { cwd: dir, stdio: 'pipe' });
    const ca = issue('-x509', '-keyout', 'ca.key', '-subj', '/CN=Millwright ephemeral CA',
      '-addext', 'basicConstraints=critical,CA:TRUE');
    fs.writeFileSync(path.join(dir, 'ca.pem'), ca);
    const leaf = issue('-CA', 'ca.pem', '-CAkey', 'ca.key', '-keyout', 'leaf.key',
      '-subj', '/CN=Millwright slot', '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', `subjectAltName=${net.isIP(hostname) ? 'IP' : 'DNS'}:${hostname}`);
    const key = fs.readFileSync(path.join(dir, 'leaf.key'));
    const spki = new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' });
    identity = {
      hostname,
      pin: createHash('sha256').update(spki).digest('base64'),
      context: tls.createSecureContext({ key, cert: Buffer.concat([leaf, ca]) }),
    };
    return identity;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// One listener per profile: a reset must never swallow another test's POST.
class SlotProxy extends SharedAssetProxy {
  constructor(origin) {
    super();
    this.slotCache = immutableCache;
    this.mutable = new Set();
    if (origin) {
      this.origin = new URL(origin);
      if (this.origin.protocol !== 'https:' || this.origin.origin !== origin)
        throw new Error('MILLWRIGHT_HTTPS_CACHE_ORIGIN must be an exact HTTPS origin');
      this.identity = localIdentity(this.origin.hostname.replace(/^\[|\]$/g, ''));
      this.secureServer = http.createServer((req, res) => this._handleHttpRequest(req, res, this.origin));
    }
  }

  _handleConnect(req, socket, head) {
    if (!this.origin || req.url !== `${this.origin.hostname}:${this.origin.port || 443}`) {
      if (this.resetToken) return socket.destroy();
      return super._handleConnect(req, socket, head);
    }
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: this.identity.context });
    secure.on('error', () => secure.destroy());
    this.secureServer.emit('connection', secure);
  }

  retainResponse(req, res, url) {
    if (req.method !== 'GET') return false;
    const cc = parseCacheControl(res.headers['cache-control']);
    if (cc.has('no-store')) return false;
    if (cc.has('immutable') && isEligibleRequest('GET', url, req.headers, url.startsWith('https:')) &&
        isCacheableResponse(res.statusCode, res.headers, req.headers))
      return true;
    this.mutable.add(url);
    return false;
  }

  _handleHttpRequest(req, res, origin) {
    if (!this.resetToken && !req.headers['x-millwright-evict'])
      return super._handleHttpRequest(req, res, origin);
    // Fail closed, including retries after reset. Never forward an eviction.
    const eviction = this.resetToken && req.headers['x-millwright-evict'] === this.resetToken;
    res.writeHead(eviction ? 204 : this.resetToken ? 200 : 403, {
      'content-type': 'text/html', 'cache-control': 'no-store',
      'x-millwright-reset': this.resetToken || '',
    });
    res.end();
  }

  async evict(page, origins) {
    if (!this.mutable.size) return;
    this.resetToken = randomUUID();
    const targets = [...this.mutable];
    const origin = new URL(targets[0]).origin;
    if (targets.some(url => new URL(url).origin !== origin) ||
        [...origins].some(visited => visited !== origin))
      throw new Error('Multiple mutable cache partitions');
    // A real document establishes the same network isolation key. Verify the
    // loopback path before issuing any unsafe method, and bypass SW handlers.
    const response = await page.goto(`${origin}/.mw-reset-${this.resetToken}`, { timeout: 5000 });
    if (response?.headers()['x-millwright-reset'] !== this.resetToken)
      throw new Error('Missing reset proxy acknowledgement');
    await page.evaluate(async ({ targets, token }) => {
      await Promise.all(targets.map(async url => {
        const res = await fetch(url, {
          method: 'POST', mode: 'same-origin', redirect: 'error',
          headers: { 'x-millwright-evict': token }, signal: AbortSignal.timeout(5000),
        });
        if (res.status !== 204 || res.headers.get('x-millwright-reset') !== token)
          throw new Error('HTTP eviction failed');
      }));
    }, { targets, token: this.resetToken });
    this.mutable.clear();
    this.resetToken = null;
  }
}

module.exports = { SlotProxy };
