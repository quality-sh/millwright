'use strict';

// Bloodwright surgical in-memory runtime patcher for pinned Playwright v1.62.1 bundles.
// Implements ratified Provenance decisions without mutating node_modules on disk:
// - res_virtualized_workers_with_process_fallback (AsyncLocalStorage single-isolate virtual workers + shared pooled browsers)
// - res_fix_four_upstream_playwright_defects (4 runtime bug fixes)
// - res_fresh_context_default_and_clean_reuse (clean reuseContext permissions/geo/headers/offline)
// - res_adopt_security_hardening_tiers (Tier-1 default fixes + Tier-2 --strict-isolation)

const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const asyncContextPath = path.join(__dirname, 'asyncContext.cjs');
const schedulerBridgePath = path.join(__dirname, 'schedulerBridge.cjs');
const warmPoolPath = path.join(__dirname, 'warmPool.cjs');
const assetCachePath = path.join(__dirname, 'assetCache.cjs');

if (!globalThis.__BLOODWRIGHT_PATCH_LOADER_INSTALLED__) {
  globalThis.__BLOODWRIGHT_PATCH_LOADER_INSTALLED__ = true;

  const strictIsolation = process.env.BLOODWRIGHT_STRICT_ISOLATION === '1';

  function replaceExact(source, label, target, replacement) {
    if (!source.includes(target)) {
      throw new Error(`[bloodwright] Failed to apply patch "${label}": target snippet not found (Playwright v1.62.1 mismatch)`);
    }
    return source.replace(target, replacement);
  }

  function patchGlobalsJs(source) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;
    source = replaceExact(
      source,
      'virtual-globals-als',
      [
        'let currentTestInfoValue = null;',
        'function setCurrentTestInfo(testInfo) {',
        '  currentTestInfoValue = testInfo;',
        '}',
        'function currentTestInfo() {',
        '  return currentTestInfoValue;',
        '}',
        'let currentFileSuite;',
        'function setCurrentlyLoadingFileSuite(suite) {',
        '  currentFileSuite = suite;',
        '}',
        'function currentlyLoadingFileSuite() {',
        '  return currentFileSuite;',
        '}',
        'let _isWorkerProcess = false;',
        'function setIsWorkerProcess() {',
        '  _isWorkerProcess = true;',
        '}',
        'function isWorkerProcess() {',
        '  return _isWorkerProcess;',
        '}',
      ].join('\n'),
      [
        'let currentTestInfoValue = null;',
        'function setCurrentTestInfo(testInfo) {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  if (s) { s.currentTestInfo = testInfo; return; }',
        '  currentTestInfoValue = testInfo;',
        '}',
        'function currentTestInfo() {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  return s ? s.currentTestInfo : currentTestInfoValue;',
        '}',
        'let currentFileSuite;',
        'function setCurrentlyLoadingFileSuite(suite) {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  if (s) { s.currentFileSuite = suite; return; }',
        '  currentFileSuite = suite;',
        '}',
        'function currentlyLoadingFileSuite() {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  return s ? s.currentFileSuite : currentFileSuite;',
        '}',
        'let _isWorkerProcess = false;',
        'function setIsWorkerProcess() {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  if (s) { s.isWorkerProcess = true; return; }',
        '  _isWorkerProcess = true;',
        '}',
        'function isWorkerProcess() {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  return s ? !!s.isWorkerProcess : _isWorkerProcess;',
        '}',
      ].join('\n'),
    );
    return prelude + source;
  }

  function patchExpectJs(source) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

    // Single-isolate virtual worker: isolate _expectConfig per worker via AsyncLocalStorage
    source = replaceExact(
      source,
      'virtual-expect-config-als',
      [
        'var _expectConfig = { testInfo: null, filteredStackTrace: unfilteredStackTrace, ignoreSnapshots: false, updateSnapshots: "missing" };',
        'function setExpectConfig(config) {',
        '  _expectConfig = config;',
        '}',
        'function expectConfig() {',
        '  return _expectConfig;',
        '}',
      ].join('\n'),
      [
        'var _expectConfig = { testInfo: null, filteredStackTrace: unfilteredStackTrace, ignoreSnapshots: false, updateSnapshots: "missing" };',
        'function setExpectConfig(config) {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  if (s) { s.expectConfig = config; return; }',
        '  _expectConfig = config;',
        '}',
        'function expectConfig() {',
        '  const s = __bwAsyncCtx.workerStorage.getStore();',
        '  return (s && s.expectConfig) ? s.expectConfig : _expectConfig;',
        '}',
      ].join('\n'),
    );

    // Defect fix #2a: expectTypes null receiver guard (matcherHint.ts:60)
    source = replaceExact(
      source,
      'defect-expect-types-null',
      'if (typeof receiver !== "object" || !types.includes(receiver._apiName)) {',
      'if (receiver === null || typeof receiver !== "object" || !types.includes(receiver._apiName)) {',
    );

    // Defect fix #2b: toHaveURL(predicate) receiver validation (toHaveURL.ts:35)
    source = replaceExact(
      source,
      'defect-toHaveURL-predicate-receiver',
      'async function toHaveURLWithPredicate(page, expected, options) {\n  const matcherName = "toHaveURL";',
      'async function toHaveURLWithPredicate(page, expected, options) {\n  const matcherName = "toHaveURL";\n  expectTypes(page, ["Page"], matcherName);',
    );

    // Defect fix #3: allow expect.poll(...).toBeOK() on single-shot APIResponse probes (expect.ts:431)
    source = replaceExact(
      source,
      'defect-expect-poll-toBeOK',
      'if (promise || customAsyncMatchers[matcherName])',
      'if (promise || (customAsyncMatchers[matcherName] && matcherName !== "toBeOK"))',
    );

    return prelude + source;
  }

  function patchCommonIndexJs(source) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

    // 1. Capture WorkerMain factory when loaded in-process by coordinator
    source = replaceExact(
      source,
      'virtual-startProcessRunner-capture',
      'function startProcessRunner(create) {\n  sendMessageToParent({ method: "ready" });',
      'function startProcessRunner(create) {\n  if (globalThis.__BLOODWRIGHT_CAPTURE_WORKER_CREATE__) {\n    globalThis.__BLOODWRIGHT_WORKER_CREATE__ = create;\n    return;\n  }\n  sendMessageToParent({ method: "ready" });',
    );

    // 2. Route sendMessageToParent through AsyncLocalStorage virtual worker channel when active
    source = replaceExact(
      source,
      'virtual-sendMessageToParent-als',
      'function sendMessageToParent(message) {\n  try {\n    process.send(message);',
      'function sendMessageToParent(message) {\n  const __bwStore = __bwAsyncCtx.workerStorage.getStore();\n  if (__bwStore && __bwStore.sendToHost) {\n    __bwStore.sendToHost(message);\n    return;\n  }\n  try {\n    process.send(message);',
    );

    // 3. Per-worker cachedFileSuites map + per-worker isolated ESM/CJS spec module loading
    source = replaceExact(
      source,
      'virtual-requireOrImport-isolation',
      [
        '  if (isModule) {',
        '    const fileName = import_url2.default.pathToFileURL(file);',
        '    const esmImport = () => eval(`import(${JSON.stringify(fileName)})`);',
      ].join('\n'),
      [
        '  if (isModule) {',
        '    const __bwStore = __bwAsyncCtx.workerStorage.getStore();',
        '    const fileName = import_url2.default.pathToFileURL(file);',
        '    const __bwUrl = __bwStore ? `${fileName.href}?bw_worker=${__bwStore.workerIndex}` : fileName;',
        '    const esmImport = () => eval(`import(${JSON.stringify(__bwUrl)})`);',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'virtual-requireOrImport-cjs-isolation',
      '  const result = require(file);',
      '  if (__bwAsyncCtx.workerStorage.getStore()) { try { delete require.cache[require.resolve(file)]; } catch {} }\n  const result = require(file);',
    );

    source = replaceExact(
      source,
      'virtual-cachedFileSuites-als',
      [
        'async function loadTestFile(file2, config, testErrors) {',
        '  if (cachedFileSuites.has(file2))',
        '    return cachedFileSuites.get(file2);',
      ].join('\n'),
      [
        'async function loadTestFile(file2, config, testErrors) {',
        '  const __bwSuiteCache = __bwAsyncCtx.workerStorage.getStore()?.cachedFileSuites || cachedFileSuites;',
        '  if (__bwSuiteCache.has(file2))',
        '    return __bwSuiteCache.get(file2);',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'virtual-cachedFileSuites-set-als',
      '    await requireOrImport(file2);\n    cachedFileSuites.set(file2, suite);',
      '    await requireOrImport(file2);\n    __bwSuiteCache.set(file2, suite);',
    );

    return prelude + source;
  }

  function patchWorkerProcessEntryJs(source) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

    // Defect fix #4: test.skip() in afterEach/afterAll records an error instead of marking passed test skipped (workerMain.ts:429-430)
    source = replaceExact(
      source,
      'defect-after-hooks-disallow-skip',
      'testInfo.duration = testInfo._timeoutManager.defaultSlot().elapsed | 0;\n    testInfo._allowSkips = true;',
      'testInfo.duration = testInfo._timeoutManager.defaultSlot().elapsed | 0;\n    testInfo._allowSkips = false;',
    );

    // Track whether the current test function requests the { page } fixture so WarmContextPool
    // only pre-warms a blank page when the test actually uses { page } (preserving context.pages().length === 0 otherwise)
    source = replaceExact(
      source,
      'virtual-track-test-uses-page',
      'const params = await this._fixtureRunner.resolveParametersForFunction(test.fn, testInfo, "test", { type: "test" });',
      'const __bwS = __bwAsyncCtx.workerStorage.getStore();\n        if (__bwS) __bwS.testUsesPage = /\\bpage\\b/.test(Function.prototype.toString.call(test.fn).slice(0, 200));\n        const params = await this._fixtureRunner.resolveParametersForFunction(test.fn, testInfo, "test", { type: "test" });',
    );

    // Single-isolate virtual worker: avoid clobbering coordinator stdout/stderr/global handlers per WorkerMain
    source = replaceExact(
      source,
      'virtual-workerMain-process-hooks',
      [
        '    process.on("unhandledRejection", (reason) => this.unhandledError(reason));',
        '    process.on("uncaughtException", (error) => this.unhandledError(error));',
        '    process.stdout.write = (chunk, cb) => {',
        '      this.dispatchEvent("stdOut", import_common3.ipc.stdioChunkToParams(chunk));',
        '      this._currentTest?._tracing.appendStdioToTrace("stdout", chunk);',
        '      if (typeof cb === "function")',
        '        process.nextTick(cb);',
        '      return true;',
        '    };',
        '    if (!process.env.PW_RUNNER_DEBUG) {',
        '      process.stderr.write = (chunk, cb) => {',
        '        this.dispatchEvent("stdErr", import_common3.ipc.stdioChunkToParams(chunk));',
        '        this._currentTest?._tracing.appendStdioToTrace("stderr", chunk);',
        '        if (typeof cb === "function")',
        '          process.nextTick(cb);',
        '        return true;',
        '      };',
        '    }',
      ].join('\n'),
      [
        '    if (!__bwAsyncCtx.workerStorage.getStore()) {',
        '      process.on("unhandledRejection", (reason) => this.unhandledError(reason));',
        '      process.on("uncaughtException", (error) => this.unhandledError(error));',
        '      process.stdout.write = (chunk, cb) => {',
        '        this.dispatchEvent("stdOut", import_common3.ipc.stdioChunkToParams(chunk));',
        '        this._currentTest?._tracing.appendStdioToTrace("stdout", chunk);',
        '        if (typeof cb === "function")',
        '          process.nextTick(cb);',
        '        return true;',
        '      };',
        '      if (!process.env.PW_RUNNER_DEBUG) {',
        '        process.stderr.write = (chunk, cb) => {',
        '          this.dispatchEvent("stdErr", import_common3.ipc.stdioChunkToParams(chunk));',
        '          this._currentTest?._tracing.appendStdioToTrace("stderr", chunk);',
        '          if (typeof cb === "function")',
        '            process.nextTick(cb);',
        '          return true;',
        '        };',
        '      }',
        '    }',
      ].join('\n'),
    );

    // Single-isolate virtual worker: never kill sibling workers' shared Chromium roots in gracefullyCloseAll()
    source = replaceExact(
      source,
      'virtual-workerMain-gracefullyClose',
      '      await fakeTestInfo._runWithTimeout(runnable, () => gracefullyCloseAll()).catch(() => {\n      });',
      '      if (!__bwAsyncCtx.workerStorage.getStore()) {\n        await fakeTestInfo._runWithTimeout(runnable, () => gracefullyCloseAll()).catch(() => {\n        });\n      }',
    );

    return prelude + source;
  }

  function patchPlaywrightIndexJs(source) {
    const prelude = [
      `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});`,
      `const { warmContextPool: __bwWarmPool } = require(${JSON.stringify(warmPoolPath)});`,
      `const { sharedAssetCache: __bwAssetCache } = require(${JSON.stringify(assetCachePath)});`,
    ].join('\n') + '\n';

    // 1. Scope _setupArtifacts csiListener strictly to its own concurrent testInfo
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
      [
        '      onApiCallEnd: (data) => {',
        '        if (data.apiName === "tracing.group")',
      ].join('\n'),
      [
        '      onApiCallEnd: (data) => {',
        '        if (globals.currentTestInfo() && globals.currentTestInfo() !== testInfo)',
        '          return;',
        '        if (data.apiName === "tracing.group")',
      ].join('\n'),
    );

    // 2. Shared in-process CDP-pipe BrowserPool inside single-isolate virtual workers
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
        '      const __bwBrowser = await __bwAsyncCtx.sharedBrowserPool.acquire(playwright, browserName, __bwRootIdx, _browserOptions);',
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

    // 3. Pre-warmed ephemeral BrowserContext pool + shared read-only static asset cache
    source = replaceExact(
      source,
      'virtual-warm-context-and-asset-cache',
      '      const context = await browser.newContext({ ...videoOptions, ...options });',
      [
        '      const __bwFullOpts = { ...videoOptions, ...options };',
        '      const __bwStoreCtx = __bwAsyncCtx.workerStorage.getStore();',
        '      const __bwWantsWarmPage = !captureVideo && !!__bwStoreCtx?.testUsesPage && !options;',
        '      const context = (__bwStoreCtx && !captureVideo)',
        '        ? await __bwWarmPool.takeOrCreate(browser, __bwFullOpts, __bwWantsWarmPage)',
        '        : await browser.newContext(__bwFullOpts);',
        '      await __bwAssetCache.installOnContext(context);',
      ].join('\n'),
    );

    // 4. Consume pre-warmed untouched blank page in page fixture (saves ~20ms newPage cold latency)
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

    return prelude + source;
  }

  function patchCoreBundleJs(source) {
    // Defect fix #1: trial: true never dispatches page input events even with force: true or dragAndDrop (dom.ts:456)
    source = replaceExact(
      source,
      'defect-trial-blocks-input-with-force-and-drag',
      'progress3.log(`  performing ${actionName} action`);\n          await action(progress3, point);',
      'progress3.log(`  performing ${actionName} action`);\n          if (!(options.trial && (force || actionName === "move and up" || actionName === "move and down")))\n            await action(progress3, point);',
    );

    // res_fresh_context_default_and_clean_reuse: resetForReuse clears permissions, geolocation, extraHTTPHeaders, offline
    source = replaceExact(
      source,
      'reuse-context-hygiene-reset',
      'await this.setStorageState(progress2, this._options.storageState, "resetForReuse");\n        await page?.resetForReuse(progress2);',
      [
        'await this.setStorageState(progress2, this._options.storageState, "resetForReuse");',
        '        await progress2.race(this.clearPermissions()).catch(() => {});',
        '        await progress2.race(this.setGeolocation(this._options.geolocation)).catch(() => {});',
        '        await progress2.race(this.setExtraHTTPHeaders(this._options.extraHTTPHeaders || [])).catch(() => {});',
        '        await progress2.race(this.setOffline(!!this._options.offline)).catch(() => {});',
        '        await page?.resetForReuse(progress2);',
      ].join('\n'),
    );

    // Tier-1 Security T1-01: bind internal SOCKS5 forwarder strictly to 127.0.0.1 and close on browser launch failure
    source = replaceExact(
      source,
      'security-t1-01-socks-loopback',
      'launchOptions.socksProxyPort = await socksProxy.listen(0);',
      'launchOptions.socksProxyPort = await socksProxy.listen(0, "127.0.0.1");',
    );
    source = replaceExact(
      source,
      'security-t1-01-socks-cleanup-on-launch-error',
      'const browser = await controller.run((progress2) => browserType.launch(progress2, launchOptions), launchOptions.timeout);',
      'let browser;\n        try {\n          browser = await controller.run((progress2) => browserType.launch(progress2, launchOptions), launchOptions.timeout);\n        } catch (launchErr) {\n          if (socksProxy) await socksProxy.close().catch(() => {});\n          throw launchErr;\n        }',
    );

    // Tier-1 Security T1-02: never allow PWTEST_UNDER_TEST to bypass filterLaunchOptions remote RCE guards
    source = replaceExact(
      source,
      'security-t1-02-filter-launch-options-firefox',
      'firefoxUserPrefs: isUnderTest() || allowUnsafe ? options.firefoxUserPrefs : void 0,',
      'firefoxUserPrefs: allowUnsafe ? options.firefoxUserPrefs : void 0,',
    );
    source = replaceExact(
      source,
      'security-t1-02-filter-launch-options-exec',
      'executablePath: isUnderTest() || allowUnsafe ? options.executablePath : void 0,',
      'executablePath: allowUnsafe ? options.executablePath : void 0,',
    );

    // Tier-1 Security T1-03: GET /json on launchServer must never disclose secret wsPath token
    source = replaceExact(
      source,
      'security-t1-03-hide-wspath-json',
      'response2.end(JSON.stringify({\n                wsEndpointPath: this._options.path\n              }));',
      'response2.end(JSON.stringify({\n                ok: true\n              }));',
    );

    // Tier-1 Security T1-06: _isAllowedOrigin must validate exact host:port (prevent cross-port CSWSH on loopback)
    source = replaceExact(
      source,
      'security-t1-06-cswsh-origin-port',
      [
        '      _isAllowedOrigin(origin) {',
        '        if (!origin)',
        '          return true;',
        '        try {',
        '          const hostname = new URL(origin).hostname.toLowerCase();',
        '          const bracketed = hostname.includes(":") ? `[${hostname}]` : hostname;',
        '          return this._allowedHosts.has(hostname) || this._allowedHosts.has(bracketed);',
        '        } catch {',
        '          return false;',
        '        }',
        '      }',
      ].join('\n'),
      [
        '      _isAllowedOrigin(origin) {',
        '        if (!origin)',
        '          return true;',
        '        try {',
        '          const parsed = new URL(origin);',
        '          const host = parsed.host.toLowerCase();',
        '          const serverPort = this.server?.address()?.port;',
        '          const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");',
        '          if (serverPort && String(serverPort) !== String(originPort))',
        '            return false;',
        '          const hostname = parsed.hostname.toLowerCase();',
        '          const bracketed = hostname.includes(":") ? `[${hostname}]` : hostname;',
        '          return this._allowedHosts.has(host) || this._allowedHosts.has(hostname) || this._allowedHosts.has(bracketed);',
        '        } catch {',
        '          return false;',
        '        }',
        '      }',
      ].join('\n'),
    );

    // Tier-1 Security T1-15: BrowserContextDispatcher.createTempFiles rejects '..' / '.' / path separators in rootDirName
    source = replaceExact(
      source,
      'security-t1-15-createTempFiles-rootDirName',
      'const tempDirWithRootName = params2.rootDirName ? import_path35.default.join(tmpDir, import_path35.default.basename(params2.rootDirName)) : tmpDir;',
      'const tempDirWithRootName = params2.rootDirName ? (() => { const base = import_path35.default.basename(params2.rootDirName); if (!base || base === "." || base === ".." || base !== params2.rootDirName || /[\\\\/]/.test(params2.rootDirName)) throw new Error("Invalid rootDirName: " + params2.rootDirName); return import_path35.default.join(tmpDir, base); })() : tmpDir;',
    );

    if (strictIsolation) {
      globalThis.__BLOODWRIGHT_STRICT_ISOLATION__ = true;
    }

    return source;
  }

  function patchRunnerIndexJs(source) {
    const prelude = `const { schedulerBridge: __bwSched } = require(${JSON.stringify(schedulerBridgePath)});\n`;

    // Hook Dispatcher.run to initialize Rust AIMD + shadow invariant monitor
    source = replaceExact(
      source,
      'sched-dispatcher-run-init',
      [
        '    for (let i = 0; i < this._testRun.config.config.workers; i++)',
        '      this._workerSlots.push({});',
        '    for (let i = 0; i < this._workerSlots.length; i++)',
        '      this._scheduleJob();',
      ].join('\n'),
      [
        '    __bwSched.init(this._testRun.config.config.workers, () => this._scheduleJob());',
        '    for (let i = 0; i < this._testRun.config.config.workers; i++)',
        '      this._workerSlots.push({});',
        '    for (let i = 0; i < this._workerSlots.length; i++)',
        '      this._scheduleJob();',
      ].join('\n'),
    );

    // Hook Dispatcher._scheduleJob to consult Rust AIMD admission ceiling & record dispatch/completion
    source = replaceExact(
      source,
      'sched-dispatcher-schedule-job',
      [
        '  _scheduleJob() {',
        '    if (this._isStopped)',
        '      return;',
        '    const jobIndex = this._findFirstJobToRun();',
        '    if (jobIndex === -1)',
        '      return;',
        '    const job = this._queue[jobIndex];',
        '    let workerIndex = this._workerSlots.findIndex((w) => !w.jobDispatcher && w.worker && w.worker.hash() === job.workerHash && !w.worker.didSendStop());',
        '    if (workerIndex === -1)',
        '      workerIndex = this._workerSlots.findIndex((w) => !w.jobDispatcher);',
        '    if (workerIndex === -1) {',
        '      return;',
        '    }',
        '    this._queue.splice(jobIndex, 1);',
        '    const jobDispatcher = new JobDispatcher(job, this._testRun, this._ignoreMaxFailures ? void 0 : () => this.stop().catch(() => {',
        '    }));',
        '    this._workerSlots[workerIndex].jobDispatcher = jobDispatcher;',
        '    void this._runJobInWorker(workerIndex, jobDispatcher).then(() => {',
        '      this._workerSlots[workerIndex].jobDispatcher = void 0;',
        '      this._checkFinished();',
        '      this._scheduleJob();',
        '    });',
        '  }',
      ].join('\n'),
      [
        '  _scheduleJob() {',
        '    if (this._isStopped)',
        '      return;',
        '    const __bwActive = this._workerSlots.filter((w) => !!w.jobDispatcher).length;',
        '    if (__bwSched.shouldThrottle(__bwActive))',
        '      return;',
        '    const jobIndex = this._findFirstJobToRun();',
        '    if (jobIndex === -1)',
        '      return;',
        '    const job = this._queue[jobIndex];',
        '    let workerIndex = this._workerSlots.findIndex((w) => !w.jobDispatcher && w.worker && w.worker.hash() === job.workerHash && !w.worker.didSendStop());',
        '    if (workerIndex === -1)',
        '      workerIndex = this._workerSlots.findIndex((w) => !w.jobDispatcher);',
        '    if (workerIndex === -1) {',
        '      return;',
        '    }',
        '    this._queue.splice(jobIndex, 1);',
        '    const jobDispatcher = new JobDispatcher(job, this._testRun, this._ignoreMaxFailures ? void 0 : () => this.stop().catch(() => {',
        '    }));',
        '    this._workerSlots[workerIndex].jobDispatcher = jobDispatcher;',
        '    const __bwStart = Date.now();',
        '    __bwSched.onDispatch(workerIndex, this._workerSlots[workerIndex].worker?.workerIndex);',
        '    void this._runJobInWorker(workerIndex, jobDispatcher).then(() => {',
        '      this._workerSlots[workerIndex].jobDispatcher = void 0;',
        '      __bwSched.onComplete(workerIndex, Date.now() - __bwStart);',
        '      this._checkFinished();',
        '      this._scheduleJob();',
        '    });',
        '  }',
      ].join('\n'),
    );

    return prelude + source;
  }

  // Hook Module.prototype._compile so Playwright's own transform/pirates hook on Module._extensions['.js']
  // can never bypass Bloodwright's in-memory patches.
  const origCompile = Module.prototype._compile;
  Module.prototype._compile = function bloodwrightCompile(content, filename) {
    const normalized = String(filename || '').replace(/\\/g, '/');
    let patcher = null;
    if (normalized.endsWith('/playwright/lib/globals.js')) {
      patcher = patchGlobalsJs;
    } else if (normalized.endsWith('/playwright/lib/matchers/expect.js')) {
      patcher = patchExpectJs;
    } else if (normalized.endsWith('/playwright/lib/common/index.js')) {
      patcher = patchCommonIndexJs;
    } else if (normalized.endsWith('/playwright/lib/worker/workerProcessEntry.js')) {
      patcher = patchWorkerProcessEntryJs;
    } else if (normalized.endsWith('/playwright/lib/runner/index.js')) {
      patcher = patchRunnerIndexJs;
    } else if (normalized.endsWith('/playwright/lib/index.js')) {
      patcher = patchPlaywrightIndexJs;
    } else if (normalized.endsWith('/playwright-core/lib/coreBundle.js')) {
      patcher = patchCoreBundleJs;
    }
    if (!patcher) {
      return origCompile.call(this, content, filename);
    }
    const patched = patcher(content);
    return origCompile.call(this, patched, filename);
  };
}
