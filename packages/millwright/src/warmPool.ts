import type { Browser, BrowserContextOptions as ContextOptions } from 'playwright';
import type { WarmContext, WarmEntry } from './types/contracts.js';
// Pre-warmed ephemeral BrowserContext (+ optional blank Page) pool for Millwright.
// Every test STILL receives a brand-new, never-used ephemeral BrowserContext (zero state reuse,
// zero cookie/storage/visited-link leakage) — we only overlap the ~22ms Chromium context/page
// creation latency asynchronously with the previous test's execution.

import { setImmediate as nextTurn } from 'node:timers/promises';
import { workerStorage, sharedBrowserPool } from './asyncContext.js';
const { getTimewarpInitScript }: { getTimewarpInitScript(): string | null } = require('../src/timewarp.js');

const DISQUALIFYING_KEYS = new Set([
  'recordVideo',
  'recordHar',
  'storageState',
  'clientCertificates',
  'proxy',
  'logger',
  'httpCredentials',
]);

function canPrewarmOptions(options: ContextOptions) {
  if (!options || typeof options !== 'object')
    return true;
  for (const key of Object.keys(options)) {
    if (DISQUALIFYING_KEYS.has(key) && Reflect.get(options, key) !== undefined)
      return false;
  }
  return true;
}

function stableSignature(options: ContextOptions) {
  if (!options || typeof options !== 'object')
    return '{}';
  const keys = Object.keys(options).sort();
  const clean: Record<string, unknown> = {};
  for (const k of keys) {
    const v = Reflect.get(options, k);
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
  _buckets = new WeakMap<Browser, Map<string, WarmEntry[]>>();
  _inFlight = new WeakMap<Browser, Map<string, number>>();
  _allWarm = new Set<WarmEntry>();
  _refills = new Set<Promise<void>>();
  _generation = 0;
  // Only the in-process dispatcher knows the local test budget. Separate
  // hosts and work stealing retain the unbounded refill policy.
  remainingTests = Infinity;
  _pendingPages = 0;
  hits = 0;
  misses = 0;

  constructor(readonly _maxPerBucket = 2) {
    sharedBrowserPool.onDisconnect((browser) => this.purgeBrowser(browser));
  }

  testStarted() {
    this.remainingTests = Math.max(0, this.remainingTests - 1);
  }

  _getBrowserMap<T>(browser: Browser, map: WeakMap<Browser, Map<string, T>>) {
    let m = map.get(browser);
    if (!m) {
      m = new Map<string, T>();
      map.set(browser, m);
    }
    return m;
  }

  purgeBrowser(browser: Browser) {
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

  async takeOrCreate(browser: Browser, options: ContextOptions, withBlankPage = false): Promise<WarmContext> {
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
      if (!candidate) break;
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

  _scheduleRefill(browser: Browser, bucketKey: string, options: ContextOptions, withBlankPage: boolean) {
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
    const generation = this._generation;
    const optionsClone = options ? { ...options } : {};

    for (let i = 0; i < needed; i++) {
      if (withBlankPage) this._pendingPages++;
      inFlightMap.set(bucketKey, (inFlightMap.get(bucketKey) || 0) + 1);
      // Exit AsyncLocalStorage before scheduling so background pre-warm NEVER fires
      // any live test's csiListener (runBeforeCreateBrowserContext / artifactsRecorder).
      const refill: Promise<void> = workerStorage.exit(async () => {
        await nextTurn();
        let context: WarmContext | undefined;
        try {
          if (generation !== this._generation || !browser.isConnected?.())
            return;
          context = await browser.newContext(optionsClone);
          if (generation !== this._generation) return;
          const twScript = getTimewarpInitScript();
          if (twScript) {
            context.__bwTimewarpApplied = true;
            await context.addInitScript(twScript).catch(() => {});
          }
          let page = null;
          if (withBlankPage) {
            page = await context.newPage();
          }
          if (generation !== this._generation || !browser.isConnected?.()) {
            return;
          }
          let q = browserBuckets.get(bucketKey);
          if (!q) {
            q = [];
            browserBuckets.set(bucketKey, q);
          }
          if (q.length >= this._maxPerBucket) {
            return;
          }
          const entry = { context, page };
          q.push(entry);
          this._allWarm.add(entry);
          context = undefined; // ownership transferred to the bucket
        } catch {
          // Browser may have closed while pre-warming; ignore cleanly
        } finally {
          if (context) {
            try { await context.close(); } catch {}
          }
          if (withBlankPage) this._pendingPages--;
          const cur = inFlightMap.get(bucketKey) || 1;
          inFlightMap.set(bucketKey, Math.max(0, cur - 1));
          this._refills.delete(refill);
        }
      });
      this._refills.add(refill);
    }
  }

  async drainAll() {
    this._generation++;
    this._buckets = new WeakMap<Browser, Map<string, WarmEntry[]>>();
    this._inFlight = new WeakMap<Browser, Map<string, number>>();
    const entries = [...this._allWarm];
    this._allWarm.clear();
    await Promise.all([...this._refills, ...entries.map(e => e.context.close().catch(() => {}))]);
  }
}

const warmContextPool = new WarmContextPool(2);

export {
  WarmContextPool,
  warmContextPool,
};
