import { singleFlight } from './singleFlight.js';

import type { Browser, BrowserContext as Context, BrowserContextOptions as ContextOptions } from 'playwright';
import type { TestInfo } from '@playwright/test';
import type { PackConfig, Pattern } from './configLoader.js';
import { sharedAssetProxy } from './assetCache.js';
import { workerStorage, sharedBrowserPool, packedProfiles } from './asyncContext.js';
import { isDeepStrictEqual } from 'node:util';
import { parsePackConfigFromEnv } from './configLoader.js';

import { PackedContextSession } from './packedSession.js';
import { createPackedContextFacade } from './packedFacade.js';
import { pinRendererAnchors } from './packedNavigation.js';

const DISQUALIFYING_KEYS = new Set([
  'recordVideo',
  'recordHar',
  'storageState',
  'clientCertificates',
  'proxy',
  'logger',
  'httpCredentials',
  'geolocation',
]);

function matchesIsolatePattern(pattern: Pattern, targetText: string) {
  if (!targetText)
    return false;
  if (typeof pattern === 'string') {
    if (pattern.includes('*')) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*');
      return new RegExp(escaped, 'i').test(targetText);
    }
    return targetText.toLowerCase().includes(pattern.toLowerCase());
  }
  if (pattern && typeof pattern === 'object' && '__re' in pattern && typeof pattern.__re === 'string') {
    try {
      return new RegExp(pattern.__re, pattern.flags || '').test(targetText);
    } catch {
      return false;
    }
  }
  if (pattern instanceof RegExp)
    return pattern.test(targetText);
  return false;
}

function isTestExplicitlyIsolated(testInfo: TestInfo, packConfig: PackConfig) {
  const patterns = packConfig && Array.isArray(packConfig.isolateTests) ? packConfig.isolateTests : [];
  if (patterns.length === 0 || !testInfo)
    return false;
  const filePath = String(testInfo.file || '').replace(/\\/g, '/');
  const fullTitle = Array.isArray(testInfo.titlePath)
    ? testInfo.titlePath.join(' › ')
    : String(testInfo.title || '');
  for (const pat of patterns) {
    if (matchesIsolatePattern(pat, filePath) || matchesIsolatePattern(pat, fullTitle))
      return true;
  }
  return false;
}

function evaluatePackEligibility(browserName: string, options: ContextOptions, captureVideo: boolean, traceActive: boolean, testInfo: TestInfo, packConfig = parsePackConfigFromEnv(process.env)) {
  if (process.env.MILLWRIGHT_PACK_RENDERERS !== '1')
    return { eligible: false, reason: 'disabled' };
  if (isTestExplicitlyIsolated(testInfo, packConfig))
    return { eligible: false, reason: 'isolateTests' };
  if (browserName !== 'chromium')
    return { eligible: false, reason: `browser:${browserName}` };
  if (captureVideo)
    return { eligible: false, reason: 'recordVideo' };
  if (traceActive)
    return { eligible: false, reason: 'trace' };
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (DISQUALIFYING_KEYS.has(key) && Reflect.get(options, key) !== undefined && Reflect.get(options, key) !== null)
        return { eligible: false, reason: `option:${key}` };
    }
    if (options.offline === true)
      return { eligible: false, reason: 'option:offline' };
    if (Array.isArray(options.permissions) && options.permissions.length > 0)
      return { eligible: false, reason: 'option:permissions' };
    if (options.extraHTTPHeaders && Object.keys(options.extraHTTPHeaders).length > 0)
      return { eligible: false, reason: 'option:extraHTTPHeaders' };
    if (options.baseURL && typeof options.baseURL === 'string' && !/^https?:\/\//.test(options.baseURL))
      return { eligible: false, reason: 'non-http-baseURL' };
  }
  return { eligible: true, reason: null };
}

function canPackContext(browserName: string, options: ContextOptions, captureVideo: boolean, traceActive: boolean, testInfo: TestInfo) {
  return evaluatePackEligibility(browserName, options, captureVideo, traceActive, testInfo).eligible;
}

function sharedBucketSignature(options: ContextOptions) {
  if (!options || typeof options !== 'object')
    return '{}';
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(options).sort()) {
    if (k === 'baseURL')
      continue;
    const v: unknown = Reflect.get(options, k);
    if (v === undefined)
      continue;
    if (typeof v === 'function')
      return null;
    clean[k] = v;
  }
  try {
    return JSON.stringify(clean);
  } catch {
    return null;
  }
}

class PackedRendererPool {
  declare _sharedContexts: WeakMap<Browser, Map<string, Promise<Context>>>;
  _allContexts;
  _seq;
  _stats;

  constructor() {
    this._sharedContexts = new WeakMap();
    this._allContexts = new Set<Context>();
    this._seq = 0;
    this._stats = { packed: 0, isolated: 0, reasons: new Map<string, number>() };

    sharedBrowserPool.onDisconnect((browser) => {
      this._sharedContexts.delete(browser);
    });
  }

  isEnabled() {
    return process.env.MILLWRIGHT_PACK_RENDERERS === '1';
  }

  _recordFallback(reason: string) {
    this._stats.isolated++;
    this._stats.reasons.set(reason, (this._stats.reasons.get(reason) || 0) + 1);
  }

  getStats() {
    return {
      packed: this._stats.packed,
      isolated: this._stats.isolated,
      reasons: Object.fromEntries(this._stats.reasons.entries()),
      router: sharedAssetProxy.getRouterDiagnostics(),
    };
  }

  // @provenance rule: rule_mw_packed_profile
  async _getSharedContext(browser: Browser, bucketSig: string, sharedOpts: ContextOptions) {
    let bySig = this._sharedContexts.get(browser);
    if (!bySig) {
      bySig = new Map();
      this._sharedContexts.set(browser, bySig);
    }
    const ctxPromise = singleFlight(bySig, bucketSig, () => {
      const profile = packedProfiles.get(browser);
      const defaults = profile && profile.options.userAgent === sharedOpts.userAgent &&
        profile.options.deviceScaleFactor === sharedOpts.deviceScaleFactor &&
        Object.entries(sharedOpts).every(([key, value]) =>
        value === undefined || isDeepStrictEqual(value, Reflect.get(profile.options, key)));
      if (defaults) packedProfiles.delete(browser);
      return workerStorage.exit(() => defaults ? Promise.resolve(profile.context) : browser.newContext(sharedOpts)).then((ctx) => {
        this._allContexts.add(ctx);
        ctx.once('close', () => {
          this._allContexts.delete(ctx);
          if (bySig.get(bucketSig) === ctxPromise)
            bySig.delete(bucketSig);
        });
        if (defaults && process.env.MILLWRIGHT_PACK_ZERO_CHURN === '1')
          return pinRendererAnchors(ctx).then(() => ctx);
        return ctx;
      });
    });
    return await ctxPromise;
  }

  // @provenance rule: rule_mw_pack_renderers_origin_isolation
  async acquire(browser: Browser, browserName: string, combinedContextOptions: ContextOptions, captureVideo: boolean, traceActive: boolean, testInfo: TestInfo) {
    const check = evaluatePackEligibility(browserName, combinedContextOptions, captureVideo, traceActive, testInfo);
    if (!check.eligible) {
      if (check.reason !== 'disabled')
        this._recordFallback(check.reason ?? 'unknown');
      return null;
    }
    if (!browser || !browser.isConnected?.()) {
      this._recordFallback('browser-disconnected');
      return null;
    }

    const bucketSig = sharedBucketSignature(combinedContextOptions);
    if (!bucketSig) {
      this._recordFallback('unhashable-options');
      return null;
    }

    if (!process.env.MILLWRIGHT_SHARED_PROXY_URL) {
      await sharedAssetProxy.ensureStarted();
    }
    const sharedOpts = { ...(combinedContextOptions || {}) };
    const testBaseURL = sharedOpts.baseURL || null;
    delete sharedOpts.baseURL;

    const sharedContext = await this._getSharedContext(browser, bucketSig, sharedOpts);
    const slotId = ++this._seq;
    this._stats.packed++;
    const session = new PackedContextSession(slotId, sharedContext, testBaseURL, testInfo);
    if (testBaseURL) {
      await session.ensureSyntheticUrl(testBaseURL);
    }
    return createPackedContextFacade(session);
  }

  async closeAll() {
    if (!globalThis.__MILLWRIGHT_HOST_BRIDGE__) {
      const total = this._stats.packed + this._stats.isolated;
      const routerDiag = sharedAssetProxy.getRouterDiagnostics();
      const mismatchEntries = Object.entries(routerDiag.passthroughOriginMismatches || {});
      if (this.isEnabled() && total > 0 && (this._stats.isolated > 0 || mismatchEntries.length > 0)) {
        const reasonParts = Array.from(this._stats.reasons.entries()).map(([k, v]) => `${k}=${v}`).join(', ');
        const suffix = reasonParts ? ` (${reasonParts})` : '';
        console.error(`[millwright] pack-renderers: ${this._stats.packed}/${total} packed, ${this._stats.isolated}/${total} native-isolated${suffix}`);
        if (mismatchEntries.length > 0) {
          const list = mismatchEntries.map(([orig, count]) => `${orig} (${count}x)`).join(', ');
          console.error(`[millwright] pack-renderers warning: passthrough origin(s) emitted real-origin Location headers: ${list}. Configure packRenderers.originMode: "rewrite" or add matching tests to packRenderers.isolateTests.`);
        }
      }
    }
    const list = Array.from(this._allContexts);
    this._allContexts.clear();
    await Promise.all(list.map(c => c.close().catch(() => {})));
  }
}

const packedRendererPool = new PackedRendererPool();

export {
  PackedRendererPool,
  packedRendererPool,
  canPackContext,
  evaluatePackEligibility,
};
