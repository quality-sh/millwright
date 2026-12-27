'use strict';

// Pre-warmed ephemeral BrowserContext (+ optional blank Page) pool for Millwright.
// Every test STILL receives a brand-new, never-used ephemeral BrowserContext (zero state reuse,
// zero cookie/storage/visited-link leakage) — we only overlap the ~22ms Chromium context/page
// creation latency asynchronously with the previous test's execution.

const { workerStorage, sharedBrowserPool } = require('./asyncContext.js');
const { getTimewarpInitScript } = require('./timewarp.js');

const DISQUALIFYING_KEYS = new Set([
  'recordVideo',
  'recordHar',
  'storageState',
  'clientCertificates',
  'proxy',
  'logger',
  'httpCredentials',
]);

function canPrewarmOptions(options) {
  if (!options || typeof options !== 'object')
    return true;
  for (const key of Object.keys(options)) {
    if (DISQUALIFYING_KEYS.has(key) && options[key] !== undefined)
      return false;
  }
  return true;
}

function stableSignature(options) {
  if (!options || typeof options !== 'object')
    return '{}';
  const keys = Object.keys(options).sort();
  const clean = {};
  for (const k of keys) {
    const v = options[k];
    if (v === undefined) continue;
    if (typeof v === 'function') return null;
    clean[k] = v;
  }
  try {
    return JSON.stringify(clean);
  } catch {
    return null;
  }
}

class WarmContextPool {
  constructor(maxPerBucket = 2) {
    this._maxPerBucket = maxPerBucket;
    // WeakMap<Browser, Map<string, Array<{ context, page }>>>
    this._buckets = new WeakMap();
    this._inFlight = new WeakMap();
    this._allWarm = new Set();
    // Only the in-process dispatcher knows the local test budget. Separate
    // hosts and work stealing retain the unbounded refill policy.
    this.remainingTests = Infinity;
    this._pendingPages = 0;
    this.hits = 0;
    this.misses = 0;

    sharedBrowserPool.onDisconnect((browser) => this.purgeBrowser(browser));
  }

  testStarted() {
    this.remainingTests = Math.max(0, this.remainingTests - 1);
  }

  _getBrowserMap(browser, map) {
    let m = map.get(browser);
    if (!m) {
      m = new Map();
      map.set(browser, m);
    }
    return m;
  }

  purgeBrowser(browser) {
    const browserBuckets = this._buckets.get(browser);
    if (!browserBuckets)
      return;
    for (const q of browserBuckets.values()) {
      for (const entry of q) {
        this._allWarm.delete(entry);
      }
    }
    this._buckets.delete(browser);
    this._inFlight.delete(browser);
  }

  async takeOrCreate(browser, options, withBlankPage = false) {
    const enabled = process.env.MILLWRIGHT_WARM_CONTEXTS !== '0';
    if (!enabled || !browser || !browser.isConnected?.() || !canPrewarmOptions(options)) {
      this.misses++;
      return await browser.newContext(options);
    }

    const sig = stableSignature(options);
    if (!sig) {
      this.misses++;
      return await browser.newContext(options);
    }

    const bucketKey = `${withBlankPage ? 'p:' : 'c:'}${sig}`;
    const browserBuckets = this._getBrowserMap(browser, this._buckets);
    const queue = browserBuckets.get(bucketKey);

    let taken = null;
    while (queue && queue.length > 0) {
      const candidate = queue.shift();
      this._allWarm.delete(candidate);
      if (candidate.context && candidate.context.browser?.()?.isConnected?.()) {
        if (!withBlankPage || (candidate.page && !candidate.page.isClosed())) {
          taken = candidate;
          break;
        }
      }
      candidate.context?.close?.().catch(() => {});
    }

    // Trigger background pre-warm for the next test (non-blocking)
    this._scheduleRefill(browser, bucketKey, options, withBlankPage);

    if (taken) {
      this.hits++;
      if (withBlankPage && taken.page) {
        taken.context.__bwWarmPage = taken.page;
      }
      return taken.context;
    }

    this.misses++;
    return await browser.newContext(options);
  }

  // @provenance rule: rule_mw_warm_context_purity
  _scheduleRefill(browser, bucketKey, options, withBlankPage) {
    const browserBuckets = this._getBrowserMap(browser, this._buckets);
    const inFlightMap = this._getBrowserMap(browser, this._inFlight);
    const currentReady = browserBuckets.get(bucketKey)?.length || 0;
    const currentInFlight = inFlightMap.get(bucketKey) || 0;
    if (currentReady + currentInFlight >= this._maxPerBucket)
      return;

    let needed = this._maxPerBucket - (currentReady + currentInFlight);
    if (withBlankPage && Number.isFinite(this.remainingTests)) {
      let available = this._pendingPages;
      for (const entry of this._allWarm)
        if (entry.page) available++;
      needed = Math.min(needed, this.remainingTests - available);
      if (needed <= 0) return;
    }
    const optionsClone = options ? { ...options } : {};

    for (let i = 0; i < needed; i++) {
      if (withBlankPage) this._pendingPages++;
      inFlightMap.set(bucketKey, (inFlightMap.get(bucketKey) || 0) + 1);
      // Exit AsyncLocalStorage before scheduling so background pre-warm NEVER fires
      // any live test's csiListener (runBeforeCreateBrowserContext / artifactsRecorder).
      workerStorage.exit(() => {
        setImmediate(async () => {
          try {
            if (!browser.isConnected?.())
              return;
            const context = await browser.newContext(optionsClone);
            const twScript = getTimewarpInitScript();
            if (twScript) {
              context.__bwTimewarpApplied = true;
              await context.addInitScript(twScript).catch(() => {});
            }
            let page = null;
            if (withBlankPage) {
              page = await context.newPage();
            }
            if (!browser.isConnected?.()) {
              await context.close().catch(() => {});
              return;
            }
            let q = browserBuckets.get(bucketKey);
            if (!q) {
              q = [];
              browserBuckets.set(bucketKey, q);
            }
            if (q.length >= this._maxPerBucket) {
              await context.close().catch(() => {});
              return;
            }
            const entry = { context, page };
            q.push(entry);
            this._allWarm.add(entry);
          } catch {
            // Browser may have closed while pre-warming; ignore cleanly
          } finally {
            if (withBlankPage) this._pendingPages--;
            const cur = inFlightMap.get(bucketKey) || 1;
            inFlightMap.set(bucketKey, Math.max(0, cur - 1));
          }
        });
      });
    }
  }

  async drainAll() {
    const entries = [...this._allWarm];
    this._allWarm.clear();
    await Promise.all(entries.map(e => e.context?.close?.().catch(() => {})));
  }
}

const warmContextPool = new WarmContextPool(2);

module.exports = {
  WarmContextPool,
  warmContextPool,
};
