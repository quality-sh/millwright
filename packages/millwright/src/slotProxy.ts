import { randomUUID } from 'node:crypto';
import { SharedAssetProxy, parseCacheControl, isEligibleRequest, isCacheableResponse } from './assetCache.js';

// Isolate the immutable-only store from the ordinary max-age asset cache.
const immutableCache = new SharedAssetProxy();

// @provenance rule: rule_mw_slot_eviction
async function postEvictions({ targets, token, probe }: {targets: string[], token: string, probe?: string}) {
  const signal = AbortSignal.timeout(5000);
  if (probe) {
    const response = await fetch(probe, { mode: 'same-origin', redirect: 'error', signal });
    if (response.headers.get('x-millwright-reset') !== token)
      throw new Error('Missing reset proxy acknowledgement');
  }
  await Promise.all(targets.map(async url => {
    const res = await fetch(url, {
      method: 'POST', mode: 'same-origin', redirect: 'error',
      headers: { 'x-millwright-evict': token }, signal,
    });
    if (res.status !== 204 || res.headers.get('x-millwright-reset') !== token)
      throw new Error('HTTP eviction failed');
  }));
}

// One listener per profile: a reset must never swallow another test's POST.
class SlotProxy extends SharedAssetProxy {
  declare slotCache: SharedAssetProxy;
  declare mutable: Set<string>;
  pending;

  constructor(origin: string | undefined) {
    super();
    this.slotCache = immutableCache;
    this.mutable = new Set();
    this.pending = 0;
    this.enablePinnedOrigin(origin);
  }

  retainResponse(req: import('node:http').IncomingMessage, res: import('node:http').IncomingMessage, url: string) {
    if (req.method !== 'GET') return false;
    const cc = parseCacheControl(res.headers['cache-control']);
    if (cc.has('no-store')) return false;
    if (cc.has('immutable') && isEligibleRequest('GET', url, req.headers, url.startsWith('https:')) &&
        isCacheableResponse(res.statusCode ?? 502, res.headers, req.headers))
      return true;
    this.mutable.add(url);
    return false;
  }

  _handleHttpRequest(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, origin?: URL) {
    if (!this.resetToken && !req.headers['x-millwright-evict']) {
      ++this.pending;
      res.once('close', () => --this.pending);
      return super._handleHttpRequest(req, res, origin);
    }
    // Fail closed, including retries after reset. Never forward an eviction.
    const eviction = this.resetToken && req.method === 'POST' &&
      req.headers['x-millwright-evict'] === this.resetToken &&
      this.mutable.delete((origin?.origin ?? '') + req.url);
    res.writeHead(eviction ? 204 : this.resetToken ? 200 : 403, {
      'content-type': 'text/html', 'cache-control': 'no-store',
      'x-millwright-reset': this.resetToken || '',
    });
    res.end();
  }

  _beginReset(origins: Set<string>) {
    this.resetToken = randomUUID();
    const targets = [...this.mutable];
    const origin = new URL(targets[0]).origin;
    if (targets.some(url => new URL(url).origin !== origin) ||
        [...origins].some(visited => visited !== origin))
      throw new Error('Multiple mutable cache partitions');
    if (origin.startsWith('https:') && origin !== this.origin?.origin)
      throw new Error('Untracked HTTPS partition');
    return { targets, token: this.resetToken, probe: `${origin}/.mw-reset-${randomUUID()}` };
  }

  async evictInPlace(origins: Set<string>, cdp: import('playwright').CDPSession, frameId: string) {
    const batch = this._beginReset(origins);
    // Never run in the application's JS realm. Keep the proxy sealed until
    // after pagehide, so a late GET cannot repopulate a just-evicted entry.
    const [{ executionContextId }] = await Promise.all([
      cdp.send('Page.createIsolatedWorld', { frameId }),
      cdp.send('Network.setBypassServiceWorker', { bypass: true }),
    ]);
    const result = await cdp.send('Runtime.evaluate', {
      contextId: executionContextId, awaitPromise: true,
      expression: `(${postEvictions})(${JSON.stringify(batch)})`,
    });
    if (result.exceptionDetails || this.mutable.size)
      throw new Error('Isolated HTTP eviction failed');
  }

  async evict(page: import('playwright').Page, origins: Set<string>, cdp: import('playwright').CDPSession) {
    if (!this.mutable.size) return;
    const { targets, token, probe: url } = this._beginReset(origins);
    // A real document establishes the same network isolation key. Verify the
    // loopback path before issuing any unsafe method, and bypass SW handlers.
    // Drive only this internal navigation over CDP. Playwright's slowMo is
    // for user actions; waiting for commit and proxy acknowledgement suffices.
    const [response] = await Promise.all([
      page.waitForResponse(url, { timeout: 5000 }),
      page.waitForURL(url, { timeout: 5000, waitUntil: 'commit' }),
      cdp.send('Page.navigate', { url }),
    ]);
    if (response?.headers()['x-millwright-reset'] !== this.resetToken)
      throw new Error('Missing reset proxy acknowledgement');
    await page.evaluate(postEvictions, { targets, token });
    if (this.mutable.size)
      throw new Error('Missing local eviction POST');
    this.resetToken = null;
  }
}

export { SlotProxy };
