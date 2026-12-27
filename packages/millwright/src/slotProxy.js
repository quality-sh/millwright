'use strict';

const { randomUUID } = require('node:crypto');
const { SharedAssetProxy, parseCacheControl, isEligibleRequest, isCacheableResponse } = require('./assetCache.js');

// Isolate the immutable-only store from the ordinary max-age asset cache.
const immutableCache = new SharedAssetProxy();

// One listener per profile: a reset must never swallow another test's POST.
class SlotProxy extends SharedAssetProxy {
  constructor(origin) {
    super();
    this.slotCache = immutableCache;
    this.mutable = new Set();
    this.enablePinnedOrigin(origin);
  }

  retainResponse(req, res, url) {
    if (req.method !== 'GET') return false;
    const cc = parseCacheControl(res.headers['cache-control']);
    if (cc.has('no-store')) return false;
    // Opt-in: prevent unconditionally refetched entry documents from
    // creating a disk cache entry. Preserve validators and subresource policy.
    if (process.env.MILLWRIGHT_V8_FAST_RESET === '1' &&
        req.headers['sec-fetch-dest'] === 'document' && res.statusCode === 200 &&
        res.headers['cache-control']?.trim().toLowerCase() === 'no-cache' &&
        !res.headers.etag && !res.headers['last-modified']) {
      res.rawHeaders.push('Cache-Control', 'no-store');
      return false;
    }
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
