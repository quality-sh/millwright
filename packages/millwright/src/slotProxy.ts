import type { CDPSession, Page } from 'playwright';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { SharedAssetProxy, parseCacheControl, isEligibleRequest, isCacheableResponse } from './assetCache.js';

const immutableCache = new SharedAssetProxy();

// @provenance rule: rule_mw_slot_eviction
async function postEvictions({ targets, token, probe }: { targets: string[]; token: string; probe?: string }) {
  const signal = AbortSignal.timeout(5000);
  const request = { mode: 'same-origin', redirect: 'error', signal } as const;
  if (probe) {
    const response = await fetch(probe, request);
    if (response.headers.get('x-millwright-reset') !== token) {
      throw new Error('Missing reset proxy acknowledgement');
    }
  }
  const eviction = { ...request, method: 'POST', headers: { 'x-millwright-evict': token } };
  await Promise.all(
    targets.map(async (url) => {
      const res = await fetch(url, eviction);
      if (res.status !== 204 || res.headers.get('x-millwright-reset') !== token) {
        throw new Error('HTTP eviction failed');
      }
    }),
  );
}

class SlotProxy extends SharedAssetProxy {
  protected override readonly slotCache = immutableCache;
  readonly mutable = new Set<string>();
  pending = 0;
  constructor(origin: string | undefined) {
    super();
    this.enablePinnedOrigin(origin);
  }

  retainResponse(req: IncomingMessage, res: IncomingMessage, url: string) {
    if (req.method !== 'GET') {
      return false;
    }
    const cc = parseCacheControl(res.headers['cache-control']);
    if (cc.has('no-store')) {
      return false;
    }
    if (
      cc.has('immutable') &&
      isEligibleRequest('GET', url, req.headers, url.startsWith('https:')) &&
      isCacheableResponse(res.statusCode ?? 502, res.headers, req.headers)
    ) {
      return true;
    }
    this.mutable.add(url);
    return false;
  }

  _handleHttpRequest(req: IncomingMessage, res: ServerResponse, origin?: URL) {
    if (!this.resetToken && !req.headers['x-millwright-evict']) {
      ++this.pending;
      res.once('close', () => --this.pending);
      return super._handleHttpRequest(req, res, origin);
    }
    const eviction =
      this.resetToken &&
      req.method === 'POST' &&
      req.headers['x-millwright-evict'] === this.resetToken &&
      this.mutable.delete((origin?.origin ?? '') + req.url);
    const status = this.resetToken ? 200 : 403;
    res.writeHead(eviction ? 204 : status, {
      'content-type': 'text/html',
      'cache-control': 'no-store',
      'x-millwright-reset': this.resetToken || '',
    });
    res.end();
  }

  _beginReset(origins: Set<string>) {
    this.resetToken = randomUUID();
    const targets = [...this.mutable];
    const origin = new URL(targets[0]).origin;
    if (
      origins.size > 1 ||
      (origins.size === 1 && !origins.has(origin)) ||
      targets.some((url, index) => index > 0 && new URL(url).origin !== origin)
    ) {
      throw new Error('Multiple mutable cache partitions');
    }
    if (origin.startsWith('https:') && origin !== this.origin?.origin) {
      throw new Error('Untracked HTTPS partition');
    }
    return { targets, token: this.resetToken, probe: `${origin}/.mw-reset-${randomUUID()}` };
  }

  async evictInPlace(origins: Set<string>, cdp: CDPSession, frameId: string) {
    const batch = this._beginReset(origins);
    // A pagehide handler can repopulate the cache until the old document is gone.
    const [{ executionContextId }] = await Promise.all([
      cdp.send('Page.createIsolatedWorld', { frameId }),
      cdp.send('Network.setBypassServiceWorker', { bypass: true }),
    ]);
    const result = await cdp.send('Runtime.evaluate', {
      contextId: executionContextId,
      awaitPromise: true,
      expression: `(${postEvictions.toString()})(${JSON.stringify(batch)})`,
    });
    if (result.exceptionDetails || this.mutable.size) {
      throw new Error('Isolated HTTP eviction failed');
    }
  }

  async evict(page: Page, origins: Set<string>, cdp: CDPSession) {
    if (!this.mutable.size) {
      return;
    }
    const { targets, token, probe: url } = this._beginReset(origins);
    const [response] = await Promise.all([
      page.waitForResponse(url, { timeout: 5000 }),
      page.waitForURL(url, { timeout: 5000, waitUntil: 'commit' }),
      cdp.send('Page.navigate', { url }),
    ]);
    if (response?.headers()['x-millwright-reset'] !== this.resetToken) {
      throw new Error('Missing reset proxy acknowledgement');
    }
    await page.evaluate(postEvictions, { targets, token });
    if (this.mutable.size) {
      throw new Error('Missing local eviction POST');
    }
    this.resetToken = null;
  }
}

export { SlotProxy };
