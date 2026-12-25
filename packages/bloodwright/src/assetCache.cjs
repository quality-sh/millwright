'use strict';

// Shared Read-Only Immutable Static-Asset Cache across ephemeral BrowserContexts.
// Strictly caches ONLY read-only static assets (JS/CSS/fonts/images/WASM) with no Set-Cookie,
// no private/no-store Cache-Control, no Authorization header, and no Cookie/Authorization Vary.
// Registered on context.route() BEFORE the test starts so user page.route() / context.route()
// (evaluated LIFO by Playwright) always takes precedence.

const STATIC_EXT_RE = /\.(?:m?js|css|woff2?|ttf|otf|svg|png|jpe?g|webp|gif|ico|wasm|map)(?:$|\?)/i;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024; // 10 MiB per asset
const MAX_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB bounded LRU

function isEligibleRequest(request) {
  if (request.method() !== 'GET')
    return false;
  const url = request.url();
  if (!url.startsWith('http://') && !url.startsWith('https://'))
    return false;
  if (!STATIC_EXT_RE.test(url))
    return false;
  const headers = request.headers();
  if (headers.authorization)
    return false;
  return true;
}

function isCacheableResponse(status, headers) {
  if (status !== 200)
    return false;
  if (headers['set-cookie'])
    return false;
  const cc = (headers['cache-control'] || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private') || cc.includes('no-cache'))
    return false;
  const vary = (headers['vary'] || '').toLowerCase();
  if (vary.includes('cookie') || vary.includes('authorization') || vary === '*')
    return false;
  return true;
}

class SharedAssetCache {
  constructor(maxBytes = MAX_TOTAL_BYTES) {
    this._maxBytes = maxBytes;
    this._totalBytes = 0;
    // Map preserves insertion order for O(1) LRU eviction: url -> { status, headers, body, size }
    this._entries = new Map();
    this._inflight = new Map();
    this.hits = 0;
    this.misses = 0;
    this.bypassed = 0;
    this.bytesSaved = 0;
  }

  get(url) {
    const entry = this._entries.get(url);
    if (!entry)
      return null;
    // Refresh LRU recency
    this._entries.delete(url);
    this._entries.set(url, entry);
    this.hits++;
    this.bytesSaved += entry.size;
    return entry;
  }

  set(url, status, headers, body) {
    const size = body.length;
    if (size > MAX_ENTRY_BYTES)
      return;
    if (this._entries.has(url)) {
      this._totalBytes -= this._entries.get(url).size;
      this._entries.delete(url);
    }
    while (this._totalBytes + size > this._maxBytes && this._entries.size > 0) {
      const oldestKey = this._entries.keys().next().value;
      const oldest = this._entries.get(oldestKey);
      this._entries.delete(oldestKey);
      this._totalBytes -= oldest.size;
    }
    // Strip hop-by-hop & encoding headers since Playwright's response.body() is already decoded
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection')
        continue;
      cleanHeaders[k] = v;
    }
    cleanHeaders['content-length'] = String(size);
    this._entries.set(url, { status, headers: cleanHeaders, body, size });
    this._totalBytes += size;
  }

  stats() {
    return {
      hits: this.hits,
      misses: this.misses,
      bypassed: this.bypassed,
      entries: this._entries.size,
      cachedBytes: this._totalBytes,
      bytesSaved: this.bytesSaved,
    };
  }

  async installOnContext(context) {
    if (process.env.BLOODWRIGHT_ASSET_CACHE !== '1')
      return;
    if (!context || context.__bwAssetCacheInstalled)
      return;
    context.__bwAssetCacheInstalled = true;

    await context.route(STATIC_EXT_RE, async (route) => {
      const request = route.request();
      if (!isEligibleRequest(request)) {
        this.bypassed++;
        await route.continue().catch(() => {});
        return;
      }

      const url = request.url();
      const cached = this.get(url);
      if (cached) {
        await route.fulfill({
          status: cached.status,
          headers: cached.headers,
          body: cached.body,
        }).catch(() => {});
        return;
      }

      // Deduplicate concurrent cold fetches of the exact same static asset across parallel workers
      if (this._inflight.has(url)) {
        try {
          const entry = await this._inflight.get(url);
          if (entry) {
            this.hits++;
            this.bytesSaved += entry.size;
            await route.fulfill({
              status: entry.status,
              headers: entry.headers,
              body: entry.body,
            }).catch(() => {});
            return;
          }
        } catch {
          // Fall through to individual fetch
        }
      }

      this.misses++;
      let resolveInflight;
      const inflightPromise = new Promise((r) => { resolveInflight = r; });
      this._inflight.set(url, inflightPromise);

      try {
        const response = await route.fetch();
        const status = response.status();
        const headers = response.headers();
        const body = await response.body();
        if (isCacheableResponse(status, headers)) {
          this.set(url, status, headers, body);
          resolveInflight(this._entries.get(url) || null);
        } else {
          this.bypassed++;
          resolveInflight(null);
        }
        await route.fulfill({ response, body }).catch(() => {});
      } catch {
        resolveInflight(null);
        await route.continue().catch(() => {});
      } finally {
        this._inflight.delete(url);
      }
    });
  }
}

const sharedAssetCache = new SharedAssetCache();

if (process.env.BLOODWRIGHT_CACHE_STATS === '1') {
  process.once('exit', () => {
    console.error('[bloodwright-asset-cache]', JSON.stringify(sharedAssetCache.stats()));
  });
}

module.exports = {
  SharedAssetCache,
  sharedAssetCache,
  isEligibleRequest,
  isCacheableResponse,
};
