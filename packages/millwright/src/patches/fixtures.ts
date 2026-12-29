import { replaceExact } from './exact.js';
import {
  asyncContextPath,
  warmPoolPath,
  v8CodeCachePoolPath,
  packedRendererPoolPath,
  timewarpPath,
} from './runtime.js';

// @provenance rule: rule_mw_virtual_artifact_scoping
export function patchPlaywrightIndexJs(source: string) {
  const prelude =
    [
      `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});`,
      `const { warmContextPool: __bwWarmPool } = require(${JSON.stringify(warmPoolPath)});`,
      `const { v8CodeCachePool: __bwV8Pool } = require(${JSON.stringify(v8CodeCachePoolPath)});`,
      `const { packedRendererPool: __bwPackedPool } = require(${JSON.stringify(packedRendererPoolPath)});`,
      `const { getTimewarpInitScript: __bwGetTimewarpScript } = require(${JSON.stringify(timewarpPath)});`,
      `function __bwIsOwnTest(testInfo) {`,
      `  const s = __bwAsyncCtx.workerStorage.getStore();`,
      `  if (!s) return true;`,
      `  return globals.currentTestInfo() === testInfo;`,
      `}`,
      `function __bwIsOwnContext(context, testInfo) {`,
      `  const s = __bwAsyncCtx.workerStorage.getStore();`,
      `  if (!s) return true;`,
      `  if (context && context.__bwOwnerTestInfo) return context.__bwOwnerTestInfo === testInfo;`,
      `  return globals.currentTestInfo() === testInfo;`,
      `}`,
      `function __bwFilterOwnedContexts(list, testInfo) {`,
      `  if (!__bwAsyncCtx.workerStorage.getStore()) return list;`,
      `  return list.filter((c) => c && c.__bwOwnerTestInfo === testInfo);`,
      `}`,
    ].join('\n') + '\n';

  source = scopeArtifacts(source);
  return prelude + patchBrowserFixtures(source);
}

function scopeArtifacts(source: string) {
  source = replaceExact(
    source,
    'virtual-isolate-playwright-singleton',
    '  playwright: [async ({}, use) => {\n    await use(require("playwright-core"));\n  }, { scope: "worker", box: true }],',
    '  playwright: [async ({}, use) => {\n    const __bwPw = require("playwright-core");\n    if (__bwAsyncCtx.workerStorage.getStore()) __bwAsyncCtx.isolatePlaywrightSingleton(__bwPw);\n    await use(__bwPw);\n  }, { scope: "worker", box: true }],',
  );

  source = replaceExact(
    source,
    'virtual-csiListener-scope',
    [
      '      onApiCallBegin: (data, channel) => {',
      '        const testInfo2 = globals.currentTestInfo();',
      '        if (!testInfo2 || data.apiName.includes("setTestIdAttribute") || data.apiName === "tracing.groupEnd")',
      '          return;',
    ].join('\n'),
    [
      '      onApiCallBegin: (data, channel) => {',
      '        const testInfo2 = globals.currentTestInfo();',
      '        if (!testInfo2 || testInfo2 !== testInfo || data.apiName.includes("setTestIdAttribute") || data.apiName === "tracing.groupEnd")',
      '          return;',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-csiListener-end-scope',
    ['      onApiCallEnd: (data) => {', '        if (data.apiName === "tracing.group")'].join('\n'),
    [
      '      onApiCallEnd: (data) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        if (data.apiName === "tracing.group")',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-csiListener-context-hooks-scope',
    [
      '      onWillPause: ({ keepTestTimeout }) => {',
      '        if (!keepTestTimeout)',
      '          globals.currentTestInfo()?._setIgnoreTimeouts(true);',
      '      },',
      '      runBeforeCreateBrowserContext: async (options) => {',
      '        for (const [key, value] of Object.entries(_combinedContextOptions)) {',
      '          if (!(key in options))',
      '            options[key] = value;',
      '        }',
      '      },',
      '      runBeforeCreateRequestContext: async (options) => {',
      '        for (const [key, value] of Object.entries(_combinedContextOptions)) {',
      '          if (!(key in options))',
      '            options[key] = value;',
      '        }',
      '      },',
      '      runAfterCreateBrowserContext: async (context) => {',
      '        context.debugger.on("pausedstatechanged", () => {',
    ].join('\n'),
    [
      '      onWillPause: ({ keepTestTimeout }) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        if (!keepTestTimeout)',
      '          globals.currentTestInfo()?._setIgnoreTimeouts(true);',
      '      },',
      '      runBeforeCreateBrowserContext: async (options) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        for (const [key, value] of Object.entries(_combinedContextOptions)) {',
      '          if (!(key in options))',
      '            options[key] = value;',
      '        }',
      '      },',
      '      runBeforeCreateRequestContext: async (options) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        for (const [key, value] of Object.entries(_combinedContextOptions)) {',
      '          if (!(key in options))',
      '            options[key] = value;',
      '        }',
      '      },',
      '      runAfterCreateBrowserContext: async (context) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        context.__bwOwnerTestInfo = testInfo;',
      '        context.debugger.on("pausedstatechanged", () => {',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-csiListener-close-hooks-scope',
    [
      '      runAfterCreateRequestContext: async (context) => {',
      '        await artifactsRecorder.didCreateRequestContext(context);',
      '      },',
      '      runBeforeCloseBrowserContext: async (context) => {',
      '        await artifactsRecorder.willCloseBrowserContext(context);',
      '      },',
      '      runBeforeCloseRequestContext: async (context) => {',
      '        await artifactsRecorder.willCloseRequestContext(context);',
      '      }',
    ].join('\n'),
    [
      '      runAfterCreateRequestContext: async (context) => {',
      '        if (!__bwIsOwnTest(testInfo))',
      '          return;',
      '        context.__bwOwnerTestInfo = testInfo;',
      '        await artifactsRecorder.didCreateRequestContext(context);',
      '      },',
      '      runBeforeCloseBrowserContext: async (context) => {',
      '        if (!__bwIsOwnContext(context, testInfo))',
      '          return;',
      '        await artifactsRecorder.willCloseBrowserContext(context);',
      '      },',
      '      runBeforeCloseRequestContext: async (context) => {',
      '        if (!__bwIsOwnContext(context, testInfo))',
      '          return;',
      '        await artifactsRecorder.willCloseRequestContext(context);',
      '      }',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-snapshot-recorder-scope',
    '    await Promise.all(this._artifactsRecorder._playwright._allPages().map((page) => this._snapshotPage(page, false)));',
    '    const __bwPages = __bwAsyncCtx.workerStorage.getStore()\n      ? __bwFilterOwnedContexts(this._artifactsRecorder._playwright._allContexts(), this.testInfo).flatMap((c) => c.pages())\n      : this._artifactsRecorder._playwright._allPages();\n    await Promise.all(__bwPages.map((page) => this._snapshotPage(page, false)));',
  );

  source = replaceExact(
    source,
    'virtual-artifacts-recorder-start-scope',
    [
      '    await Promise.all(this._playwright._allContexts().map((context) => this.didCreateBrowserContext(context)));',
      '    const existingApiRequests = Array.from(this._playwright.request._contexts);',
    ].join('\n'),
    [
      '    await Promise.all(__bwFilterOwnedContexts(this._playwright._allContexts(), testInfo).map((context) => this.didCreateBrowserContext(context)));',
      '    const existingApiRequests = __bwFilterOwnedContexts(Array.from(this._playwright.request._contexts), testInfo);',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-artifacts-recorder-finish-scope',
    [
      '    const leftoverContexts = this._playwright._allContexts();',
      '    const leftoverApiRequests = Array.from(this._playwright.request._contexts);',
    ].join('\n'),
    [
      '    const leftoverContexts = __bwFilterOwnedContexts(this._playwright._allContexts(), this._testInfo);',
      '    const leftoverApiRequests = __bwFilterOwnedContexts(Array.from(this._playwright.request._contexts), this._testInfo);',
    ].join('\n'),
  );

  return source;
}

function patchBrowserFixtures(source: string) {
  source = replaceExact(
    source,
    'virtual-shared-browser-fixture',
    [
      '    const browser = await playwright[browserName].launch();',
      '    if (process.env.PLAYWRIGHT_DASHBOARD)',
      '      await browser.bind(`worker-${workerInfo.parallelIndex}`);',
      '    await use(browser);',
      '    await browser.close({ reason: "Test ended." });',
    ].join('\n'),
    [
      '    const __bwStore = __bwAsyncCtx.workerStorage.getStore();',
      '    if (__bwStore && __bwStore.sharedBrowserRootCount > 0) {',
      '      const __bwRootIdx = workerInfo.parallelIndex % __bwStore.sharedBrowserRootCount;',
      '      const __bwDevice = workerInfo.project.use;',
      '      __bwStore.browserAcquireArgs = { playwright, browserName, rootIdx: __bwRootIdx, launchOptions: _browserOptions, device: __bwDevice };',
      '      const __bwBrowser = await __bwAsyncCtx.sharedBrowserPool.acquire(playwright, browserName, __bwRootIdx, _browserOptions, __bwDevice.viewport, __bwDevice);',
      '      await use(__bwBrowser);',
      '      return;',
      '    }',
      '    const browser = await playwright[browserName].launch();',
      '    if (process.env.PLAYWRIGHT_DASHBOARD)',
      '      await browser.bind(`worker-${workerInfo.parallelIndex}`);',
      '    await use(browser);',
      '    await browser.close({ reason: "Test ended." });',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'virtual-warm-context-and-asset-cache',
    '      const context = await browser.newContext({ ...videoOptions, ...options });',
    [
      '      const __bwStoreCtx = __bwAsyncCtx.workerStorage.getStore();',
      '      let __bwLiveBrowser = browser;',
      '      if (__bwStoreCtx && __bwStoreCtx.sharedBrowserRootCount > 0 && !__bwLiveBrowser.isConnected() && __bwStoreCtx.browserAcquireArgs) {',
      '        const __a = __bwStoreCtx.browserAcquireArgs;',
      '        __bwLiveBrowser = await __bwAsyncCtx.sharedBrowserPool.acquire(__a.playwright, __a.browserName, __a.rootIdx, __a.launchOptions, __a.device.viewport, __a.device);',
      '      }',
      '      const __bwFullOpts = { ..._combinedContextOptions, ...videoOptions, ...options };',
      '      const __bwTraceActive = !!testInfo._tracing.traceOptions();',
      '      const __bwWantsWarmPage = !captureVideo && !__bwTraceActive && !!__bwStoreCtx?.testUsesPage && !options;',
      '      let __bwPackedCtx = null;',
      '      if (__bwPackedPool.isEnabled() && !captureVideo && !__bwTraceActive && !options) {',
      '        const __bName = __bwStoreCtx?.browserAcquireArgs?.browserName || __bwLiveBrowser.browserType?.().name?.() || "chromium";',
      '        __bwPackedCtx = await __bwPackedPool.acquire(__bwLiveBrowser, __bName, __bwFullOpts, captureVideo, __bwTraceActive, testInfo);',
      '      }',
      '      let __bwV8Slot = null;',
      '      if (!__bwPackedCtx && __bwV8Pool.isEnabled() && __bwWantsWarmPage && __bwStoreCtx?.browserAcquireArgs) {',
      '        const __a = __bwStoreCtx.browserAcquireArgs;',
      '        __bwV8Slot = await __bwV8Pool.acquire(__a.playwright, __a.browserName, testInfo.parallelIndex, __a.launchOptions, __bwFullOpts, captureVideo, __bwTraceActive);',
      '      }',
      '      const context = __bwPackedCtx',
      '        ? __bwPackedCtx',
      '        : __bwV8Slot',
      '          ? __bwV8Slot.context',
      '          : (__bwStoreCtx && !captureVideo && !__bwTraceActive)',
      '            ? await __bwWarmPool.takeOrCreate(__bwLiveBrowser, __bwFullOpts, __bwWantsWarmPage)',
      '            : await __bwLiveBrowser.newContext({ ...videoOptions, ...options });',
      '      if (__bwStoreCtx && !context.__bwOwnerTestInfo) context.__bwOwnerTestInfo = testInfo;',
      '      const __bwTwScript = __bwGetTimewarpScript();',
      '      if (__bwTwScript && !context.__bwTimewarpApplied) {',
      '        context.__bwTimewarpApplied = true;',
      '        await context.addInitScript(__bwTwScript).catch(() => {});',
      '      }',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'v8-code-cache-before-close-artifacts',
    '        const closeReason = testInfo.status === "timedOut" ? "Test timeout of " + testInfo.timeout + "ms exceeded." : "Test ended.";\n        await context.close({ reason: closeReason });',
    '        const closeReason = testInfo.status === "timedOut" ? "Test timeout of " + testInfo.timeout + "ms exceeded." : "Test ended.";\n        if (context.__bwV8Slot || context.__bwPackedSession) {\n          const __mwPw = __bwStoreCtx?.browserAcquireArgs?.playwright;\n          if (__mwPw?._instrumentation?.runBeforeCloseBrowserContext) {\n            await __mwPw._instrumentation.runBeforeCloseBrowserContext(context).catch(() => {});\n          }\n        }\n        await context.close({ reason: closeReason });',
  );

  source = replaceExact(
    source,
    'virtual-warm-page-consume',
    [
      '  page: async ({ context, _reuseContext }, use) => {',
      '    if (!_reuseContext) {',
      '      await use(await context.newPage());',
    ].join('\n'),
    [
      '  page: async ({ context, _reuseContext }, use) => {',
      '    if (!_reuseContext) {',
      '      const __bwPrePage = context.__bwWarmPage && !context.__bwWarmPage.isClosed() ? context.__bwWarmPage : null;',
      '      if (__bwPrePage) context.__bwWarmPage = null;',
      '      await use(__bwPrePage || await context.newPage());',
    ].join('\n'),
  );

  return source;
}
