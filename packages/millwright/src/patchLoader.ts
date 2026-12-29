declare global {
  var __MILLWRIGHT_PATCH_LOADER_INSTALLED__: boolean | undefined;
  var __mwFastPathFallbacks: { stack: number; channel: number } | undefined;
}

import fs = require('node:fs');
import Module = require('node:module');
import path = require('node:path');

const asyncContextPath = path.join(__dirname, 'asyncContext.js');
const schedulerBridgePath = path.join(__dirname, 'schedulerBridge.js');
const warmPoolPath = path.join(__dirname, 'warmPool.js');
const v8CodeCachePoolPath = path.join(__dirname, 'v8CodeCachePool.js');
const packedRendererPoolPath = path.join(__dirname, 'packedRendererPool.js');
const workStealClientPath = path.join(__dirname, 'workStealClient.js');
const lazyPaintDriverPath = path.join(__dirname, 'lazyPaintDriver.js');
const timewarpPath = path.join(__dirname, 'timewarp.js');
const workerHostPoolPath = path.join(__dirname, 'workerHostPool.js');

if (!globalThis.__MILLWRIGHT_PATCH_LOADER_INSTALLED__) {
  globalThis.__MILLWRIGHT_PATCH_LOADER_INSTALLED__ = true;

  const strictIsolation = process.env.MILLWRIGHT_STRICT_ISOLATION === '1';
  const defaults = process.env.MILLWRIGHT_MEGA_STACK !== '0';
  const enabled = (value: string | undefined) => value === undefined ? defaults : value === '1';
  const diagnostics = process.env.MILLWRIGHT_FASTPATH_DIAGNOSTICS === '1';
  if (diagnostics) globalThis.__mwFastPathFallbacks = { stack: 0, channel: 0 };
  const fastStacks = enabled(process.env.MILLWRIGHT_EXP_STACK_FASTPATH);
  const chromiumArm = process.env.MILLWRIGHT_EXPERIMENT_CHROMIUM ?? (defaults ? 'chromium-combo' : '');
  const lifecycle = ['page-lifecycle', 'chromium-combo', 'st-bs-notf'].includes(chromiumArm);

  let cacheDir: string | undefined, loaderHash: string | undefined;
  const hash = (): import('node:crypto').Hash => require('node:crypto').createHash('sha256');
  if (process.env.MILLWRIGHT_PATCH_CACHE === '1' && Module.enableCompileCache) {
    try {
      loaderHash = hash().update(fs.readFileSync(__filename)).digest('hex');
      const result = Module.enableCompileCache();
      cacheDir = Module.getCompileCacheDir?.() ?? result.directory;
    } catch {}
  }

  // @provenance rule: rule_mw_patch_disk
  function cachedCoreBundle(content: string, filename: string) {
    const env = process.env;
    const config = JSON.stringify([loaderHash, __dirname, filename, strictIsolation,
      fastStacks, diagnostics, chromiumArm,
      enabled(env.MILLWRIGHT_EXPERIMENT_RACE_STACKS), enabled(env.MILLWRIGHT_EXP_CHANNEL_FASTPATH),
      env.MILLWRIGHT_EXPERIMENT_NO_STREAM === '1']);
    const key = hash().update(config).update(content, 'utf16le').digest('hex');
    const checksum = (body: Buffer) => hash().update(key).update(body).digest();
    const file = path.join(cacheDir!, key + '.mwpatch');
    try {
      const entry = fs.readFileSync(file);
      const body = entry.subarray(32);
      if (checksum(body).equals(entry.subarray(0, 32)))
        return body.toString('utf16le');
    } catch {}
    const patched = patchCoreBundleJs(content);
    const temp = file + '.' + require('node:crypto').randomUUID();
    try {
      const body = Buffer.from(patched, 'utf16le');
      fs.writeFileSync(temp, Buffer.concat([checksum(body), body]), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {
      try { fs.unlinkSync(temp); } catch {}
    }
    return patched;
  }

  // @provenance rule: rule_mw_patch_count
  function replaceExact(source: string, label: string, target: string, replacement: string) {
    const first = source.indexOf(target);
    const end = first + target.length;
    if (first < 0 || source.indexOf(target, end) !== -1) {
      const count = first < 0 ? 0 : source.split(target).length - 1;
      throw new Error(`[millwright] Failed to apply patch "${label}": expected 1 target(s), found ${count} (Playwright v1.62.1 mismatch)`);
    }
    return source.slice(0, first) + replacement + source.slice(end);
  }

  function patchGlobalsJs(source: string) {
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

  function patchExpectJs(source: string) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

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

    source = replaceExact(
      source,
      'defect-expect-types-null',
      'if (typeof receiver !== "object" || !types.includes(receiver._apiName)) {',
      'if (receiver === null || typeof receiver !== "object" || !types.includes(receiver._apiName)) {',
    );

    source = replaceExact(
      source,
      'defect-toHaveURL-predicate-receiver',
      'async function toHaveURLWithPredicate(page, expected, options) {\n  const matcherName = "toHaveURL";',
      'async function toHaveURLWithPredicate(page, expected, options) {\n  const matcherName = "toHaveURL";\n  expectTypes(page, ["Page"], matcherName);',
    );

    source = replaceExact(
      source,
      'defect-expect-poll-toBeOK',
      'if (promise || customAsyncMatchers[matcherName])',
      'if (promise || (customAsyncMatchers[matcherName] && matcherName !== "toBeOK"))',
    );

    return prelude + source;
  }

  // @provenance rule: rule_mw_error_locations
  function patchCommonIndexJs(source: string) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

    source = replaceExact(
      source,
      'virtual-startProcessRunner-capture',
      'function startProcessRunner(create) {\n  sendMessageToParent({ method: "ready" });',
      'function startProcessRunner(create) {\n  if (globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__) {\n    globalThis.__MILLWRIGHT_WORKER_CREATE__ = create;\n    return;\n  }\n  sendMessageToParent({ method: "ready" });',
    );

    source = replaceExact(
      source,
      'virtual-sendMessageToParent-als',
      'function sendMessageToParent(message) {\n  try {\n    process.send(message);',
      'function sendMessageToParent(message) {\n  const __bwStore = __bwAsyncCtx.workerStorage.getStore();\n  if (__bwStore && __bwStore.sendToHost) {\n    __bwStore.sendToHost(message);\n    return;\n  }\n  try {\n    process.send(message);',
    );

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
      'virtual-esm-source-map',
      '    retrieveSourceMap(source) {\n      if (!sourceMaps.has(source))',
      '    retrieveSourceMap(source) {\n      if (!sourceMaps.has(source)) source = source.replace(/\\?bw_worker=\\d+$/, "");\n      if (!sourceMaps.has(source))',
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

  // @provenance rule: rule_mw_virtual_page_closure
  // @provenance rule: rule_mw_step_locations
  function patchWorkerProcessEntryJs(source: string) {
    const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;
    if (lifecycle) {
      source = replaceExact(source, 'warm-test-start', 'entries.delete(tests[i].id);',
        `entries.delete(tests[i].id);\n        require(${JSON.stringify(warmPoolPath)}).warmContextPool.testStarted();`);
    }

    if (enabled(process.env.MILLWRIGHT_EXPERIMENT_STEP_STACKS)) {
      source = replaceExact(
        source,
        'experiment-step-stacks',
        'const filteredStack = filteredStackTrace3(captureRawStack());',
        'const filteredStack = !data.box && (data.location || (parentStep?.group ?? data.group) === "internal") ? [] : filteredStackTrace3(captureRawStack());',
      );
    }

    source = replaceExact(
      source,
      'defect-after-hooks-disallow-skip',
      'testInfo.duration = testInfo._timeoutManager.defaultSlot().elapsed | 0;\n    testInfo._allowSkips = true;',
      'testInfo.duration = testInfo._timeoutManager.defaultSlot().elapsed | 0;\n    testInfo._allowSkips = false;',
    );

    source = replaceExact(
      source,
      'virtual-track-test-uses-page',
      '    for (const name of names)\n      this._collectFixturesInSetupOrder(this.pool.resolve(name), collector);\n    for (const registration of collector)\n      await this._setupFixtureForRegistration(registration, testInfo, runnable);',
      '    for (const name of names)\n      this._collectFixturesInSetupOrder(this.pool.resolve(name), collector);\n    const __bwS = __bwAsyncCtx.workerStorage.getStore();\n    if (__bwS && autoFixtures === "test") {\n      __bwS.testUsesPage = Array.from(collector).some((r) => r && r.name === "page");\n    }\n    for (const registration of collector)\n      await this._setupFixtureForRegistration(registration, testInfo, runnable);',
    );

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

    source = replaceExact(
      source,
      'virtual-workerMain-gracefullyClose',
      '      await fakeTestInfo._runWithTimeout(runnable, () => gracefullyCloseAll()).catch(() => {\n      });',
      '      if (!__bwAsyncCtx.workerStorage.getStore()) {\n        await fakeTestInfo._runWithTimeout(runnable, () => gracefullyCloseAll()).catch(() => {\n        });\n      }',
    );

    return prelude + source;
  }

  // @provenance rule: rule_mw_virtual_artifact_scoping
  function patchPlaywrightIndexJs(source: string) {
    const prelude = [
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
      [
        '      onApiCallEnd: (data) => {',
        '        if (data.apiName === "tracing.group")',
      ].join('\n'),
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

    return prelude + source;
  }

  // @provenance rule: rule_mw_mega_stack
  // @provenance rule: rule_mw_lazy_world
  function patchCoreBundleJs(source: string) {
    if (lifecycle || chromiumArm === 'v8-safe' || chromiumArm === 'v8-optin') {
      const pool: string = require('node:url').pathToFileURL(path.join(__dirname, 'browserPool.mjs')).href;
      const pipeArgs = '\n        chromeArguments.push(`--user-data-dir=${userDataDir}`);\n        chromeArguments.push("--remote-debugging-pipe");';
      source = replaceExact(source, 'chromium-experiment-args',
        'const chromeArguments = this._innerDefaultArgs(options);' + pipeArgs,
        `const chromeArguments = (await import(${JSON.stringify(pool)})).experimentArgs(this._innerDefaultArgs(options), ${JSON.stringify(chromiumArm)});` + pipeArgs);
    }
    if (lifecycle) {
      source = replaceExact(source, 'blank-world-init',
        '              this._client._sendMayFail("Page.createIsolatedWorld", {',
        `              const createWorld = () => this._client._sendMayFail("Page.createIsolatedWorld", {`);
      source = replaceExact(source, 'blank-world-defer',
        '                worldName: this._crPage.utilityWorldName\n              });\n            }\n            const isInitialEmptyPage',
        `                worldName: this._crPage.utilityWorldName
              });
              if (this._isMainFrame() && localFrames.length === 1 && ["", ":", "about:blank"].includes(frame.url()))
                frame.__mwCreateWorld = createWorld;
              else
                createWorld();
            }
            const isInitialEmptyPage`);
      source = replaceExact(source, 'blank-world-demand',
        'return this._contextData.get(world).contextPromise.then(',
        `const data = this._contextData.get(world);
        let ready = data.contextPromise;
        if (world === "utility" && this.__mwCreateWorld && !data.context && !this._detachedScope.isClosed()) {
          const create = this.__mwCreateWorld;
          if (!this.__mwPendingWorld) {
            // Only contextCreated confirms the world; a successful command does not.
            const attempt = async () => {
              for (let i = 0; i < 2; ++i) {
                const reply = await create().catch(() => undefined);
                if (reply?.executionContextId || this.__mwCreateWorld !== create || this._detachedScope.isClosed())
                  return data.contextPromise;
              }
              throw new Error("Could not create isolated world");
            };
            const pending = Promise.race([ready, attempt()]).finally(() => {
              if (this.__mwPendingWorld === pending) this.__mwPendingWorld = undefined;
            });
            this.__mwPendingWorld = pending;
          }
          ready = this.__mwPendingWorld;
        }
        return ready.then(`);
      source = replaceExact(source, 'blank-world-clear', 'contextCreated(world, context2) {',
        'contextCreated(world, context2) {\n        if (world === "utility") this.__mwCreateWorld = undefined;');
    }
    source = replaceExact(
      source,
      'virtual-boxed-stack-prefix',
      '_boxedStackPrefixes = prefixes;',
      `_boxedStackPrefixes = [...prefixes, ${JSON.stringify(__dirname + path.sep)}];`,
    );

    if (enabled(process.env.MILLWRIGHT_EXPERIMENT_RACE_STACKS)) {
      source = replaceExact(
        source,
        'experiment-race-stack-capture',
        'const frames = (new Error().stack || "").split("\\n");\n        if (this._terminateError)',
        'const frames = new Error();\n        if (this._terminateError)',
      );
      source = replaceExact(
        source,
        'experiment-race-stack-format',
        'function cloneError(error, frames) {\n  const clone = new Error();',
        'function cloneError(error, capture) {\n  const frames = (capture.stack || "").split("\\n");\n  const clone = new Error();',
      );
    }

    if (fastStacks) {
      source = replaceExact(
        source,
        'exp-captureLibraryStackTrace-direct',
        'function captureLibraryStackTrace() {',
        [
          'const __mwApiNameRe = /(API|JS|CDP|[A-Z])([^\\d]+)\\d?\\.(.*)/;',
          'function __mwNormalizeAPIName(name) {',
          '  if (!name) return "";',
          '  const match = name.match(__mwApiNameRe);',
          '  if (!match) return name;',
          '  return match[1].toLowerCase() + match[2] + "." + match[3];',
          '}',
          'function __mwExtractCallSiteFn(frame, nextName) {',
          '  const functionName = nextName || frame.getFunctionName();',
          '  const isConstructor = frame.isConstructor();',
          '  const isMethodCall = !(frame.isToplevel() || isConstructor);',
          '  let fname = "";',
          '  if (isMethodCall) {',
          '    let typeName = frame.getTypeName();',
          '    if (typeName === "[object Object]") typeName = "null";',
          '    const methodName = frame.getMethodName();',
          '    if (functionName) {',
          '      if (typeName && functionName.indexOf(typeName) !== 0) fname = typeName + "." + functionName;',
          '      else fname = functionName;',
          '    } else {',
          '      fname = typeName + "." + (methodName || "<anonymous>");',
          '    }',
          '  } else if (isConstructor) {',
          '    fname = functionName || "<anonymous>";',
          '  } else if (functionName) {',
          '    fname = functionName;',
          '  }',
          '  return fname;',
          '}',
          'let __mwSmsRef = null;',
          'function captureLibraryStackTrace() {',
          '  const origPrepare = Error.prepareStackTrace;',
          '  if (showInternalStackFrames() || (origPrepare && !origPrepare.__mwFastSourceMap)) return __mwCaptureLibraryStackTraceSlow();',
          '  const prevLimit = Error.stackTraceLimit;',
          '  let callSites;',
          '  try {',
          '    Error.stackTraceLimit = 50;',
          '    Error.prepareStackTrace = (_, s) => s;',
          '    callSites = new Error().stack;',
          '  } finally {',
          '    Error.prepareStackTrace = origPrepare;',
          '    Error.stackTraceLimit = prevLimit;',
          '  }',
          '  if (!Array.isArray(callSites)) return __mwCaptureLibraryStackTraceSlow();',
          '  if (!__mwSmsRef) __mwSmsRef = require("./utilsBundle").sourceMapSupport;',
          '  const mapFast = origPrepare ? __mwSmsRef._fastMapPosition : null;',
          '  const playwrightCoreDir = coreDir();',
          '  const len = callSites.length;',
          '  let apiName = "";',
          '  let prevIsLib = false;',
          '  let prevSite = null;',
          '  const kept = [];',
          '  for (let i = 0; i < len; i++) {',
          '    const cs = callSites[i];',
          '    if (cs.isNative()) continue;',
          '    if (cs.isEval()) return __mwCaptureLibraryStackTraceSlow();',
          '    const rawFile = cs.getFileName() || cs.getScriptNameOrSourceURL();',
          '    if (!rawFile) continue;',
          '    if (rawFile.startsWith("internal") || rawFile.startsWith("node:")) continue;',
          '    let file = rawFile;',
          '    let line = cs.getLineNumber() || 0;',
          '    let column = cs.getColumnNumber() || 0;',
          '    let mappedPos = null;',
          '    const rawNorm = rawFile.startsWith("file://") ? fileURLToPath(rawFile) : rawFile;',
          '    const isRawLib = !!playwrightCoreDir && rawNorm.startsWith(playwrightCoreDir);',
          '    if (!isRawLib && mapFast) {',
          '      mappedPos = mapFast(rawFile, line, column - 1);',
          '      if (mappedPos) {',
          '        file = mappedPos.source;',
          '        line = mappedPos.line;',
          '        column = mappedPos.column + 1;',
          '      }',
          '    }',
          '    if (file.startsWith("file://")) file = fileURLToPath(file);',
          '    const isLib = isRawLib || (!!playwrightCoreDir && file.startsWith(playwrightCoreDir));',
          '    if (!apiName && prevIsLib && !isLib && prevSite) {',
          '      apiName = __mwNormalizeAPIName(__mwExtractCallSiteFn(prevSite, null));',
          '    }',
          '    prevIsLib = isLib;',
          '    prevSite = cs;',
          '    if (!isLib && filterStackFile(file)) kept.push({ cs, file, line, column, rawIdx: i });',
          '  }',
          '  const frames = new Array(kept.length);',
          '  for (let i = 0; i < kept.length; i++) {',
          '    const item = kept[i];',
          '    let nextName = null;',
          '    if (mapFast && item.rawIdx + 1 < len) {',
          '      const caller = callSites[item.rawIdx + 1];',
          '      if (!caller.isNative()) {',
          '        const cf = caller.getFileName() || caller.getScriptNameOrSourceURL();',
          '        if (cf && !cf.startsWith("node:") && !(playwrightCoreDir && cf.startsWith(playwrightCoreDir))) {',
          '          const cp = mapFast(cf, caller.getLineNumber() || 0, (caller.getColumnNumber() || 1) - 1);',
          '          if (cp && cp.name) nextName = cp.name;',
          '        }',
          '      }',
          '    }',
          '    const fname = __mwExtractCallSiteFn(item.cs, nextName);',
          '    frames[i] = fname ? { file: item.file, line: item.line, column: item.column, function: fname } : { file: item.file, line: item.line, column: item.column };',
          '  }',
          '  return { frames, apiName };',
          '}',
          'function __mwCaptureLibraryStackTraceSlow() {',
          ...(diagnostics ? ['  globalThis.__mwFastPathFallbacks.stack++;'] : []),
        ].join('\n'),
      );

      source = replaceExact(
        source,
        'exp-protocol-error-lazy',
        [
          '      async send(method, params2) {',
          '        if (this._crashed || this._closed || this._connection._closed || this._connection._browserDisconnectedLogs)',
          '          throw new ProtocolError(this._crashed ? "crashed" : "closed", void 0, this._connection._browserDisconnectedLogs);',
          '        const id = this._connection._rawSend(this._sessionId, method, params2);',
          '        return new Promise((resolve, reject) => {',
          '          this._callbacks.set(id, { resolve, reject, error: new ProtocolError("error", method) });',
          '        });',
          '      }',
          '      _sendMayFail(method, params2) {',
          '        return this.send(method, params2).catch((error) => debugLogger.log("error", error));',
          '      }',
          '      _onMessage(object) {',
          '        if (object.id && this._callbacks.has(object.id)) {',
          '          const callback = this._callbacks.get(object.id);',
          '          this._callbacks.delete(object.id);',
          '          if (object.error) {',
          '            callback.error.setMessage(object.error.message);',
          '            callback.reject(callback.error);',
          '          } else {',
          '            callback.resolve(object.result);',
          '          }',
        ].join('\n'),
        [
          '      async send(method, params2) {',
          '        if (this._crashed || this._closed || this._connection._closed || this._connection._browserDisconnectedLogs)',
          '          throw new ProtocolError(this._crashed ? "crashed" : "closed", void 0, this._connection._browserDisconnectedLogs);',
          '        const id = this._connection._rawSend(this._sessionId, method, params2);',
          `        const eagerErr = (${diagnostics} || showInternalStackFrames() || isUnderTest()) ? new ProtocolError("error", method) : null;`,
          '        try {',
          '          return await new Promise((resolve, reject) => {',
          '            this._callbacks.set(id, { resolve, reject });',
          '          });',
          '        } catch (failure) {',
          '          if (failure instanceof Error) throw failure;',
          '          const err = eagerErr || new ProtocolError("error", method);',
          '          err.setMessage(failure.message);',
          '          err.type = failure.type;',
          '          err.logs = failure.logs;',
          '          throw err;',
          '        }',
          '      }',
          '      _sendMayFail(method, params2) {',
          '        return this.send(method, params2).catch((error) => debugLogger.log("error", error));',
          '      }',
          '      _onMessage(object) {',
          '        const callback = object.id && this._callbacks.get(object.id);',
          '        if (callback) {',
          '          this._callbacks.delete(object.id);',
          '          if (object.error) {',
          '            callback.reject({ type: "error", message: object.error.message });',
          '          } else {',
          '            callback.resolve(object.result);',
          '          }',
        ].join('\n'),
      );

      source = replaceExact(
        source,
        'exp-protocol-error-lazy-reject',
        [
          '      _rejectPendingCallbacks(message) {',
          '        for (const callback of this._callbacks.values()) {',
          '          callback.error.setMessage(message);',
          '          callback.error.type = this._crashed ? "crashed" : "closed";',
          '          callback.error.logs = this._connection._browserDisconnectedLogs;',
          '          callback.reject(callback.error);',
          '        }',
          '        this._callbacks.clear();',
          '      }',
        ].join('\n'),
        [
          '      _rejectPendingCallbacks(message) {',
          '        for (const callback of this._callbacks.values()) {',
          '          callback.reject({ type: this._crashed ? "crashed" : "closed", message, logs: this._connection._browserDisconnectedLogs });',
          '        }',
          '        this._callbacks.clear();',
          '      }',
        ].join('\n'),
      );
    }

    if (enabled(process.env.MILLWRIGHT_EXP_CHANNEL_FASTPATH)) {
      source = replaceExact(
        source,
        'exp-pooled-createGuid',
        'function createGuid() {\n  return import_crypto.default.randomBytes(16).toString("hex");\n}',
        [
          'let __mwGuidPool = null;',
          'let __mwGuidOff = 4096;',
          'function createGuid() {',
          '  if (__mwGuidOff >= 4096) {',
          '    if (!__mwGuidPool) __mwGuidPool = Buffer.allocUnsafe(4096);',
          '    import_crypto.default.randomFillSync(__mwGuidPool);',
          '    __mwGuidOff = 0;',
          '  }',
          '  const hex = __mwGuidPool.toString("hex", __mwGuidOff, __mwGuidOff + 16);',
          '  __mwGuidOff += 16;',
          '  return hex;',
          '}',
        ].join('\n'),
      );

      source = replaceExact(
        source,
        'exp-maybeFindValidator-cache',
        [
          'function maybeFindValidator(type3, method, kind) {',
          '  const schemeName = type3 + (kind === "Initializer" ? "" : method[0].toUpperCase() + method.substring(1)) + kind;',
          '  return scheme[schemeName];',
          '}',
        ].join('\n'),
        [
          'const __mwValCache = Object.create(null);',
          'function maybeFindValidator(type3, method, kind) {',
          '  let byKind = __mwValCache[kind];',
          '  if (!byKind) byKind = __mwValCache[kind] = Object.create(null);',
          '  let byType = byKind[type3];',
          '  if (!byType) byType = byKind[type3] = Object.create(null);',
          '  const cached = byType[method];',
          '  if (cached) return cached;',
          '  const schemeName = type3 + (kind === "Initializer" ? "" : method[0].toUpperCase() + method.substring(1)) + kind;',
          '  const v = scheme[schemeName];',
          '  if (v) { byType[method] = v; return v; }',
          '  return void 0;',
          '}',
        ].join('\n'),
      );

      source = replaceExact(
        source,
        'exp-tObject-hoist-entries',
        [
          '    tObject = (s) => {',
          '      return (arg, path66, context2) => {',
          '        if (Object.is(arg, null))',
          '          throw new ValidationError(`${path66}: expected object, got null`);',
          '        if (typeof arg !== "object")',
          '          throw new ValidationError(`${path66}: expected object, got ${typeof arg}`);',
          '        const result2 = {};',
          '        for (const [key, v] of Object.entries(s)) {',
          '          const value2 = v(arg[key], path66 ? path66 + "." + key : key, context2);',
          '          if (!Object.is(value2, void 0))',
          '            result2[key] = value2;',
          '        }',
        ].join('\n'),
        [
          '    tObject = (s) => {',
          '      const __entries = Object.entries(s);',
          '      const __len = __entries.length;',
          '      return (arg, path66, context2) => {',
          '        if (arg === null)',
          '          throw new ValidationError(`${path66}: expected object, got null`);',
          '        if (typeof arg !== "object")',
          '          throw new ValidationError(`${path66}: expected object, got ${typeof arg}`);',
          '        const result2 = {};',
          '        for (let __i = 0; __i < __len; __i++) {',
          '          const __pair = __entries[__i];',
          '          const key = __pair[0];',
          '          const value2 = __pair[1](arg[key], path66 ? path66 + "." + key : key, context2);',
          '          if (value2 !== void 0)',
          '            result2[key] = value2;',
          '        }',
        ].join('\n'),
      );

      source = replaceExact(
        source,
        'exp-createChannel-cache',
        [
          '      _createChannel(base) {',
          '        const channel = new Proxy(base, {',
          '          get: (obj, prop) => {',
          '            if (typeof prop === "string") {',
          '              const validator = maybeFindValidator(this._type, prop, "Params");',
          '              const { internal } = getMetainfo({ type: this._type, method: prop }) || {};',
          '              if (validator) {',
          '                return async (params2, options = {}) => {',
          '                  return await this._wrapApiCall(async (apiZone) => {',
          '                    const validatedParams = validator(params2, "", this._validatorToWireContext());',
          '                    const { signal, timeout = 0 } = options;',
          '                    if (!apiZone.internal && !apiZone.reported) {',
          '                      apiZone.reported = true;',
          '                      this._instrumentation.onApiCallBegin(apiZone, { type: this._type, method: prop, params: params2 });',
          '                      logApiCall(this._logger, `=> ${apiZone.apiName} started`);',
          '                      return await this._connection.sendMessageToServer(this, prop, validatedParams, { ...apiZone, signal, timeout });',
          '                    }',
          '                    return await this._connection.sendMessageToServer(this, prop, validatedParams, { internal: true, signal, timeout });',
          '                  }, { internal });',
          '                };',
          '              }',
          '            }',
          '            return obj[prop];',
          '          }',
          '        });',
          '        channel._object = this;',
          '        return channel;',
          '      }',
        ].join('\n'),
        [
          '      _createChannel(base) {',
          '        const owner = this;',
          '        const ownerType = this._type;',
          '        const __cache = Object.create(null);',
          '        const channel = new Proxy(base, {',
          '          get: (obj, prop) => {',
          '            if (typeof prop === "string") {',
          '              const cached = __cache[prop];',
          '              if (cached !== void 0) return cached || obj[prop];',
          '              const validator = maybeFindValidator(ownerType, prop, "Params");',
          '              if (validator) {',
          '                const { internal } = getMetainfo({ type: ownerType, method: prop }) || {};',
          '                const fn = async (params2, options = {}) => {',
          '                  return await owner._wrapApiCall(async (apiZone) => {',
          '                    const validatedParams = validator(params2, "", owner._validatorToWireContext());',
          '                    const { signal, timeout = 0 } = options;',
          '                    if (!apiZone.internal && !apiZone.reported) {',
          '                      apiZone.reported = true;',
          '                      owner._instrumentation.onApiCallBegin(apiZone, { type: ownerType, method: prop, params: params2 });',
          '                      logApiCall(owner._logger, `=> ${apiZone.apiName} started`);',
          '                      return await owner._connection.sendMessageToServer(owner, prop, validatedParams, { ...apiZone, signal, timeout });',
          '                    }',
          '                    return await owner._connection.sendMessageToServer(owner, prop, validatedParams, { internal: true, signal, timeout });',
          '                  }, { internal });',
          '                };',
          '                __cache[prop] = fn;',
          '                return fn;',
          '              }',
          ...(diagnostics ? ['              globalThis.__mwFastPathFallbacks.channel++;'] : []),
          '              __cache[prop] = false;',
          '            }',
          '            return obj[prop];',
          '          }',
          '        });',
          '        channel._object = this;',
          '        return channel;',
          '      }',
        ].join('\n'),
      );
    }
    source = replaceExact(
      source,
      'v8-slot-features',
      '        const chromeArguments = [...chromiumSwitches()];\n        chromeArguments.push("--enable-unsafe-swiftshader");',
      `        const chromeArguments = [...chromiumSwitches()];
        if (args.includes("--disable-features=BackgroundResourceFetch")) {
          const prefix = "--disable-features=";
          const index = chromeArguments.findIndex(arg => arg.startsWith(prefix));
          const features = new Set(disabledFeatures);
          for (let i = args.length - 1; i >= 0; --i) {
            if (!args[i].startsWith(prefix)) continue;
            for (const name of args[i].slice(prefix.length).split(",")) features.add(name);
            args.splice(i, 1);
          }
          chromeArguments[index] = prefix + [...features].join(",");
        }
        chromeArguments.push("--enable-unsafe-swiftshader");`,
    );

    if (process.env.MILLWRIGHT_EXPERIMENT_NO_STREAM === '1') {
      source = replaceExact(
        source,
        'experiment-module-cache',
        '    disabledFeatures = [\n',
        '    disabledFeatures = [\n      "ScriptStreaming",\n',
      );
    }

    source = replaceExact(
      source,
      'defect-trial-blocks-input-with-force-and-drag',
      'progress3.log(`  performing ${actionName} action`);\n          await action(progress3, point);',
      'progress3.log(`  performing ${actionName} action`);\n          if (!(options.trial && (force || actionName === "move and up" || actionName === "move and down")))\n            await action(progress3, point);',
    );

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

    source = replaceExact(
      source,
      'security-t1-03-hide-wspath-json',
      'response2.end(JSON.stringify({\n                wsEndpointPath: this._options.path\n              }));',
      'response2.end(JSON.stringify({\n                ok: true\n              }));',
    );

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

    source = replaceExact(
      source,
      'security-t1-15-createTempFiles-rootDirName',
      'const tempDirWithRootName = params2.rootDirName ? import_path35.default.join(tmpDir, import_path35.default.basename(params2.rootDirName)) : tmpDir;',
      'const tempDirWithRootName = params2.rootDirName ? (() => { const base = import_path35.default.basename(params2.rootDirName); if (!base || base === "." || base === ".." || base !== params2.rootDirName || /[\\\\/]/.test(params2.rootDirName)) throw new Error("Invalid rootDirName: " + params2.rootDirName); return import_path35.default.join(tmpDir, base); })() : tmpDir;',
    );

    const lazyPaintPrelude = [
      `const { attachLazyPaintDriver: __mwAttachLazyPaint } = require(${JSON.stringify(lazyPaintDriverPath)});`,
      `const { attachTimewarpCDP: __mwAttachTimewarp } = require(${JSON.stringify(timewarpPath)});`,
    ].join('\n') + '\n';
    source = lazyPaintPrelude + source;

    source = replaceExact(
      source,
      'lazy-paint-crpage-attach',
      'this._mainFrameSession = new FrameSession(this, client, targetId, null);',
      'this._mainFrameSession = new FrameSession(this, client, targetId, null);\n        __mwAttachLazyPaint(client, this._page);\n        __mwAttachTimewarp(client);',
    );

    source = replaceExact(
      source,
      'lazy-paint-focus-layout',
      'async _focus(progress2, resetSelectionIfNotFocused) {',
      [
        'async _focus(progress2, resetSelectionIfNotFocused) {',
        '        const driver = this._page.delegate._mainFrameSession?._client?.__mwLazyPaint;',
        '        if (driver) await progress2.race(driver._flushGeometry());',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'lazy-paint-explicit-page-cdp-session',
      'return rootSession.attachToTarget(targetId);',
      [
        'const __mwSession = await rootSession.attachToTarget(targetId);',
        '        const __mwPage = page instanceof Page ? page : page._page;',
        '        __mwPage.delegate._mainFrameSession._client.__mwLazyPaint?.wrapSession(__mwSession._session);',
        '        return __mwSession;',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'lazy-paint-capture-screenshot',
      'const result2 = await progress2.race(this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport }));',
      'const __mwLpCap = this._mainFrameSession._client.__mwLazyPaint;\n        const result2 = await progress2.race(__mwLpCap ? __mwLpCap.withPaint(() => this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport })) : this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport }));',
    );

    source = replaceExact(
      source,
      'lazy-paint-start-screencast',
      [
        '      startScreencast(options) {',
        '        this._mainFrameSession._client.send("Page.startScreencast", {',
      ].join('\n'),
      [
        '      startScreencast(options) {',
        '        if (this._mainFrameSession._client.__mwLazyPaint) this._mainFrameSession._client.__mwLazyPaint.acquireScreencast();',
        '        this._mainFrameSession._client.send("Page.startScreencast", {',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'lazy-paint-stop-screencast',
      [
        '      stopScreencast() {',
        '        this._mainFrameSession._client._sendMayFail("Page.stopScreencast").catch(() => {',
      ].join('\n'),
      [
        '      stopScreencast() {',
        '        if (this._mainFrameSession._client.__mwLazyPaint) this._mainFrameSession._client.__mwLazyPaint.releaseScreencast();',
        '        this._mainFrameSession._client._sendMayFail("Page.stopScreencast").catch(() => {',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'lazy-paint-print-to-pdf',
      '        const result2 = await this._client.send("Page.printToPDF", {',
      '        const __mwSendPdf = (p) => this._client.__mwLazyPaint ? this._client.__mwLazyPaint.withPaint(() => this._client.send("Page.printToPDF", p)) : this._client.send("Page.printToPDF", p);\n        const result2 = await __mwSendPdf({',
    );

    if (strictIsolation) {
      const validate = 'function validateBrowserContextOptions(options, browserOptions) {';
      source = replaceExact(source, 'strict-context-tls', validate, `${validate}
  if (options.ignoreHTTPSErrors || options.clientCertificates?.length)
    throw new Error("[millwright] --strict-isolation forbids ignoreHTTPSErrors and clientCertificates");`);
    }

    return source;
  }

  // @provenance rule: rule_mw_ws_blob_prune
  // @provenance rule: rule_mw_wave_reservation
  function patchRunnerIndexJs(source: string) {
    const prelude = [
      `const { schedulerBridge: __bwSched } = require(${JSON.stringify(schedulerBridgePath)});`,
      `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});`,
      `const { warmContextPool: __bwWarmPool } = require(${JSON.stringify(warmPoolPath)});`,
      `const { v8CodeCachePool: __bwV8Pool } = require(${JSON.stringify(v8CodeCachePoolPath)});`,
      `const { packedRendererPool: __bwPackedPool } = require(${JSON.stringify(packedRendererPoolPath)});`,
      `const { workStealClient: __bwWs } = require(${JSON.stringify(workStealClientPath)});`,
      `const { workerHostPool: __bwHostPool } = require(${JSON.stringify(workerHostPoolPath)});`,
    ].join('\n') + '\n';

    source = replaceExact(
      source,
      'sched-dispatcher-run-init',
      [
        '    this._queue = testGroups;',
        '    for (const group of testGroups)',
        '      this._updateCounterForWorkerHash(group.workerHash, 1);',
        '    this._isStopped = false;',
        '    this._workerSlots = [];',
        '    if (!this._ignoreMaxFailures && this._testRun.hasReachedMaxFailures())',
        '      void this.stop();',
        '    for (let i = 0; i < this._testRun.config.config.workers; i++)',
        '      this._workerSlots.push({});',
        '    for (let i = 0; i < this._workerSlots.length; i++)',
        '      this._scheduleJob();',
        '    this._checkFinished();',
        '    await this._finished;',
      ].join('\n'),
      [
        '    await __bwHostPool.prepare(this._testRun.config.config.workers);',
        `    this._bwPace = ${enabled(process.env.MILLWRIGHT_WAVE0_PACE)} && !__bwHostPool.isSharded() && Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS) > 0;`,
        '    if (this._bwPace) await __bwAsyncCtx.sharedBrowserPool.prewarm(this._testRun.config, testGroups);',
        '    this._bwSlowLaunch = this._testRun.config.projects.some(p => p.project.use?.launchOptions?.slowMo > 0);',
        '    if (__bwWs.isEnabled()) {',
        '      await __bwWs.register(testGroups, this._testRun.config.config.rootDir, this._ignoreMaxFailures ? 0 : this._testRun.config.config.maxFailures);',
        '      __bwWs.startHeartbeat(() => { void this.stop().catch(() => {}); });',
        '      this._queue = [];',
        '    } else {',
        '      this._queue = testGroups;',
        ...(lifecycle ? ['      __bwWarmPool.remainingTests = testGroups.reduce((n, group) => n + group.tests.length, 0);'] : []),
        '      for (const group of testGroups)',
        '        this._updateCounterForWorkerHash(group.workerHash, 1);',
        '    }',
        '    this._isStopped = false;',
        '    __bwSched.init(this._testRun.config.config.workers, () => this._scheduleJob());',
        '    this._bwStopPromise = null;',
        '    this._workerSlots = [];',
        '    if (!this._ignoreMaxFailures && this._testRun.hasReachedMaxFailures())',
        '      void this.stop();',
        '    for (let i = 0; i < this._testRun.config.config.workers; i++)',
        '      this._workerSlots.push({});',
        '    for (let i = 0; i < this._workerSlots.length; i++)',
        '      this._scheduleJob();',
        '    this._checkFinished();',
        '    try {',
        '      await this._finished;',
        '      if (this._bwError) throw this._bwError;',
        '    } finally {',
        '      await __bwSched.shutdown();',
        '      if (__bwWs.isEnabled()) {',
        '        __bwWs.stopHeartbeat();',
        '        await __bwWs.releaseAll();',
        '      }',
        '    }',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'sched-dispatcher-stop-teardown',
      [
        '  async stop() {',
        '    if (this._isStopped)',
        '      return;',
        '    this._isStopped = true;',
        '    await Promise.all(this._workerSlots.map(({ worker }) => worker?.stop()));',
        '    this._checkFinished();',
        '  }',
      ].join('\n'),
      [
        '  async stop() {',
        '    if (this._isStopped)',
        '      return this._bwStopPromise;',
        '    this._isStopped = true;',
        '    for (const slot of this._workerSlots) slot.cancelReservation?.();',
        '    this._bwStopPromise = (async () => {',
        '      try {',
        '        await Promise.all(this._workerSlots.map(({ worker }) => worker?.stop()));',
        '      } finally {',
        '        if (__bwWs.isEnabled()) __bwWs.stopHeartbeat();',
        '        await __bwHostPool.shutdownAll().catch(() => {});',
        '        await __bwWarmPool.drainAll().catch(() => {});',
        '        await __bwPackedPool.closeAll().catch(() => {});',
        '        await __bwV8Pool.closeAll().catch(() => {});',
        '        await __bwAsyncCtx.sharedBrowserPool.closeAll().catch(() => {});',
        '        this._checkFinished();',
        '      }',
        '    })();',
        '    return this._bwStopPromise;',
        '  }',
      ].join('\n'),
    );

    source = replaceExact(source, 'worksteal-skipped',
      '    if (jobDispatcher.skipWholeJob())\n      return;',
      '    if (jobDispatcher.skipWholeJob())\n      return true;');

    source = replaceExact(
      source,
      'worksteal-preserve-lease-on-retries',
      [
        '    if (!this._isStopped) {',
        '      if (result.remainingJob) {',
        '        this._queue.unshift(result.remainingJob);',
        '        this._updateCounterForWorkerHash(result.remainingJob.workerHash, 1);',
        '      }',
        '      if (result.isolatedRetriesJob) {',
        '        this._isolatedJobs.add(result.isolatedRetriesJob);',
        '        this._queue.push(result.isolatedRetriesJob);',
        '        this._updateCounterForWorkerHash(result.isolatedRetriesJob.workerHash, 1);',
        '      }',
        '    }',
      ].join('\n'),
      [
        '    if (job.__bwLease && result.didFail) {',
        '      job.__bwLease.failedCount = (job.__bwLease.failedCount || 0) + 1;',
        '    }',
        '    if (!this._isStopped) {',
        '      if (result.remainingJob) {',
        '        if (job.__bwLease) { result.remainingJob.__bwLease = job.__bwLease; job.__bwLease.pendingLocalJobs++; }',
        '        this._queue.unshift(result.remainingJob);',
        '        this._updateCounterForWorkerHash(result.remainingJob.workerHash, 1);',
        '      }',
        '      if (result.isolatedRetriesJob) {',
        '        if (job.__bwLease) { result.isolatedRetriesJob.__bwLease = job.__bwLease; job.__bwLease.pendingLocalJobs++; }',
        '        this._isolatedJobs.add(result.isolatedRetriesJob);',
        '        this._queue.push(result.isolatedRetriesJob);',
        '        this._updateCounterForWorkerHash(result.isolatedRetriesJob.workerHash, 1);',
        '      }',
        '    }',
        '    if (startError && job.__bwLease) this._bwError = new Error(startError.message || "Worker failed to start");',
        '    return !startError && !this._isStopped;',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'worksteal-check-finished-and-redundancy',
      [
        '  _checkFinished() {',
        '    if (this._finished.isDone())',
        '      return;',
        '    if (this._queue.length && !this._isStopped)',
        '      return;',
        '    if (this._workerSlots.some((w) => !!w.jobDispatcher))',
        '      return;',
        '    this._finished.resolve();',
        '  }',
        '  _isWorkerRedundant(worker) {',
      ].join('\n'),
      [
        '  _checkFinished() {',
        '    if (this._finished.isDone())',
        '      return;',
        '    if (this._queue.length && !this._isStopped)',
        '      return;',
        '    if (this._workerSlots.some((w) => !!w.jobDispatcher))',
        '      return;',
        '    if (__bwWs.isEnabled() && ((!this._isStopped && !__bwWs.isDrained()) || __bwWs.hasInFlightClaims()))',
        '      return;',
        '    this._finished.resolve();',
        '  }',
        '  _isWorkerRedundant(worker) {',
        '    if (__bwWs.isEnabled() && !__bwWs.isDrained()) return false;',
      ].join('\n'),
    );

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
        '    if (jobIndex === -1) {',
        '      if (__bwWs.isEnabled() && !__bwWs.isDrained()) {',
        '        const __freeSlot = this._workerSlots.findIndex((w) => !w.jobDispatcher);',
        '        if (__freeSlot !== -1) {',
        '          const __pref = this._workerSlots.filter((w) => !w.jobDispatcher && w.worker && !w.worker.didSendStop()).map((w) => w.worker.hash());',
        '          void __bwWs.claimNext(__pref).then((res) => {',
        '            if (this._isStopped) { this._checkFinished(); return; }',
        '            if (res.action === "run" && res.group) {',
        '              this._queue.push(res.group);',
        '              this._updateCounterForWorkerHash(res.group.workerHash, 1);',
        '              this._scheduleJob();',
        '            } else if (res.action === "stop") {',
        '              void this.stop().catch(() => {});',
        '            } else if (res.action === "wait") {',
        '              __bwWs.scheduleWaitRetry(res.retry_after_ms, () => { this._scheduleJob(); this._checkFinished(); });',
        '              this._checkFinished();',
        '            } else {',
        '              this._checkFinished();',
        '            }',
        '          }).catch((err) => {',
        '            this._bwError ??= err;',
        '            void this.stop().catch(() => {});',
        '            this._checkFinished();',
        '          });',
        '        }',
        '      }',
        '      return;',
        '    }',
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
        '    const __bwSlot = this._workerSlots[workerIndex];',
        '    const __bwColdSlot = __bwV8Pool.isEnabled() && process.env.MILLWRIGHT_V8_FAST_RESET === "1";',
        '    const __bwSlotRamp = this._bwSlowLaunch ? Math.min(8400, workerIndex * 1200) : Math.min(5400, workerIndex * 650);',
        '    let __bwDelay = this._bwPace && !__bwSlot.bwStarted && this._workerSlots.length >= 4',
        '      ? (__bwColdSlot ? __bwSlotRamp : Math.min(500, workerIndex * 80)) : 0;',
        '    const __bwInterval = this._bwPace && this._workerSlots.length >= 32 && process.env.MILLWRIGHT_PACK_RENDERERS === "1" ? Number(process.env.MILLWRIGHT_PACK_ADMIT_MS) : 0;',
        '    if (__bwInterval > 0 && __bwInterval <= 1000 && (!__bwSlot.bwStarted || process.env.MILLWRIGHT_PACK_WAVE_ONLY !== "1")) {',
        '      const now = Date.now();',
        '      __bwDelay = Math.max(0, (this._bwNextAdmission || 0) - now);',
        '      this._bwNextAdmission = now + __bwDelay + __bwInterval;',
        '    }',
        '    __bwSlot.jobState = "reserved";',
        '    const __bwRun = async () => {',
        '      let executed = false;',
        '      let start;',
        '      try {',
        '        if (__bwDelay) await new Promise(resolve => {',
        '          const timer = setTimeout(resolve, __bwDelay);',
        '          __bwSlot.cancelReservation = () => { clearTimeout(timer); resolve(); };',
        '        });',
        '        __bwSlot.cancelReservation = undefined;',
        '        if (this._isStopped) return;',
        '        __bwSched.onDispatch(workerIndex, __bwSlot.worker?.workerIndex);',
        '        __bwSlot.jobState = "running";',
        '        __bwSlot.bwStarted = true;',
        '        start = Date.now();',
        '        executed = await this._runJobInWorker(workerIndex, jobDispatcher);',
        '      } finally {',
        '        if (__bwSlot.jobState === "running") {',
        '          __bwSlot.jobState = "completed";',
        '          try { __bwSched.onComplete(workerIndex, Date.now() - start); }',
        '          catch (err) { this._bwError ??= err; }',
        '        } else __bwSlot.jobState = "cancelled";',
        '        const lease = job.__bwLease;',
        '        if (lease) {',
        '          if (!executed) lease.aborted = true;',
        '          if (--lease.pendingLocalJobs === 0) {',
        '            if (lease.aborted) await __bwWs.releaseLease(lease);',
        '            else {',
        '              const result = await __bwWs.finishLease(lease);',
        '              if (result.accepted !== true) throw new Error("[millwright-coord] lease " + lease.leaseId + " completion " + result.state + ": " + (result.reason || lease.groupKey));',
        '              if (result.stop) void this.stop().catch(() => {});',
        '            }',
        '          }',
        '        }',
        '      }',
        '    };',
        '    void (async () => {',
        '      try {',
        '        await __bwRun();',
        '      } catch (err) {',
        '        this._bwError ??= err || new Error("Dispatcher job rejected");',
        '      } finally {',
        '        __bwSlot.jobDispatcher = void 0;',
        '        if (this._bwError) void this.stop().catch(() => {});',
        '        this._checkFinished();',
        '        this._scheduleJob();',
        '      }',
        '    })();',
        '  }',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'worksteal-blob-reporter-prune',
      '    const lines = this._messages.map((m) => JSON.stringify(m) + "\\n");',
      [
        '    if (__bwWs.isEnabled()) {',
        '      const __execIds = new Set();',
        '      for (const __m of this._messages) {',
        '        if (__m.method === "onTestBegin" && __m.params?.testId) __execIds.add(__m.params.testId);',
        '        else if (__m.method === "onTestEnd" && __m.params?.test?.testId) __execIds.add(__m.params.test.testId);',
        '      }',
        '      const __pruneEntries = (entries) => {',
        '        const out = [];',
        '        for (const e of entries || []) {',
        '          if (typeof e.testId === "string") {',
        '            if (__execIds.has(e.testId)) out.push(e);',
        '          } else if (Array.isArray(e.entries)) {',
        '            const kept = __pruneEntries(e.entries);',
        '            if (kept.length > 0) out.push({ ...e, entries: kept });',
        '          }',
        '        }',
        '        return out;',
        '      };',
        '      for (const __m of this._messages) {',
        '        if (__m.method === "onProject" && __m.params?.project?.suites) {',
        '          __m.params.project.suites = __m.params.project.suites',
        '            .map((s) => ({ ...s, entries: __pruneEntries(s.entries) }))',
        '            .filter((s) => s.entries.length > 0);',
        '        }',
        '      }',
        '    }',
        '    const lines = this._messages.map((m) => JSON.stringify(m) + "\\n");',
      ].join('\n'),
    );

    return prelude + source;
  }

  function patchUtilsBundleJs(source: string) {
    if (!fastStacks) {
      return source;
    }
    source = replaceExact(
      source,
      'exp-sms-zero-clone-prepareStackTrace',
      [
        '    function prepareStackTrace(error51, stack) {',
        '      if (emptyCacheBetweenOperations) {',
        '        fileContentsCache = {};',
        '        sourceMapCache = {};',
        '      }',
        '      var name = error51.name || "Error";',
        '      var message = error51.message || "";',
        '      var errorString = name + ": " + message;',
        '      var state = { nextPosition: null, curPosition: null };',
        '      var processedStack = [];',
        '      for (var i2 = stack.length - 1; i2 >= 0; i2--) {',
        '        processedStack.push("\\n    at " + wrapCallSite(stack[i2], state));',
        '        state.nextPosition = state.curPosition;',
        '      }',
        '      state.curPosition = state.nextPosition = null;',
        '      return errorString + processedStack.reverse().join("");',
        '    }',
      ].join('\n'),
      [
        '    var __mwHeaderLenCached = -1;',
        '    function __mwGetHeaderLen() {',
        '      if (__mwHeaderLenCached === -1) {',
        '        var noHeader = /^v(10\\.1[6-9]|10\\.[2-9][0-9]|10\\.[0-9]{3,}|1[2-9]\\d*|[2-9]\\d|\\d{3,}|11\\.11)/;',
        '        __mwHeaderLenCached = noHeader.test(globalProcessVersion()) ? 0 : 62;',
        '      }',
        '      return __mwHeaderLenCached;',
        '    }',
        '    function __mwFastMapPosition(source, line, column) {',
        '      var sm = sourceMapCache[source];',
        '      if (sm && !sm.map) return null;',
        '      var hdr = __mwGetHeaderLen();',
        '      if (line === 1 && column > hdr && !isInBrowser()) column -= hdr;',
        '      var pos = mapSourcePosition({ source, line, column });',
        '      if (pos.source === source && pos.line === line && pos.column === column && !pos.name) return null;',
        '      return pos;',
        '    }',
        '    function __mwFormatCallSite(frame, state) {',
        '      if (frame.isNative()) {',
        '        state.curPosition = null;',
        '        return String(frame);',
        '      }',
        '      var source = frame.getFileName() || frame.getScriptNameOrSourceURL();',
        '      if (!source) return String(wrapCallSite(frame, state));',
        '      var lineNum = frame.getLineNumber();',
        '      var colRaw = frame.getColumnNumber();',
        '      var column = colRaw - 1;',
        '      var hdr = __mwGetHeaderLen();',
        '      if (lineNum === 1 && column > hdr && !isInBrowser() && !frame.isEval()) column -= hdr;',
        '      var sm = sourceMapCache[source];',
        '      var mappedSource = source;',
        '      var mappedLine = lineNum;',
        '      var mappedCol = column + 1;',
        '      if (sm && !sm.map) {',
        '        state.curPosition = null;',
        '      } else {',
        '        var position = mapSourcePosition({ source, line: lineNum, column });',
        '        state.curPosition = position.name ? position : null;',
        '        mappedSource = position.source;',
        '        mappedLine = position.line;',
        '        mappedCol = position.column + 1;',
        '      }',
        '      var fileLocation = mappedSource || "<anonymous>";',
        '      if (mappedLine != null) {',
        '        fileLocation += ":" + mappedLine;',
        '        if (mappedCol) fileLocation += ":" + mappedCol;',
        '      }',
        '      var nextName = state.nextPosition && state.nextPosition.name;',
        '      var functionName = nextName || frame.getFunctionName();',
        '      var out = "";',
        '      var addSuffix = true;',
        '      var isConstructor = frame.isConstructor();',
        '      var isMethodCall = !(frame.isToplevel() || isConstructor);',
        '      if (isMethodCall) {',
        '        var typeName = frame.getTypeName();',
        '        if (typeName === "[object Object]") typeName = "null";',
        '        var methodName = frame.getMethodName();',
        '        if (functionName) {',
        '          if (typeName && functionName.indexOf(typeName) != 0) out += typeName + ".";',
        '          out += functionName;',
        '          if (methodName && functionName.indexOf("." + methodName) != functionName.length - methodName.length - 1) out += " [as " + methodName + "]";',
        '        } else {',
        '          out += typeName + "." + (methodName || "<anonymous>");',
        '        }',
        '      } else if (isConstructor) {',
        '        out += "new " + (functionName || "<anonymous>");',
        '      } else if (functionName) {',
        '        out += functionName;',
        '      } else {',
        '        out += fileLocation;',
        '        addSuffix = false;',
        '      }',
        '      if (addSuffix) out += " (" + fileLocation + ")";',
        '      return out;',
        '    }',
        '    function prepareStackTrace(error51, stack) {',
        '      if (emptyCacheBetweenOperations) {',
        '        fileContentsCache = {};',
        '        sourceMapCache = {};',
        '      }',
        '      var name = error51.name || "Error";',
        '      var message = error51.message || "";',
        '      var errorString = name + ": " + message;',
        '      var state = { nextPosition: null, curPosition: null };',
        '      var len = stack.length;',
        '      var processedStack = new Array(len);',
        '      for (var i2 = len - 1; i2 >= 0; i2--) {',
        '        processedStack[i2] = "\\n    at " + __mwFormatCallSite(stack[i2], state);',
        '        state.nextPosition = state.curPosition;',
        '      }',
        '      state.curPosition = state.nextPosition = null;',
        '      return errorString + processedStack.join("");',
        '    }',
        '    prepareStackTrace.__mwFastSourceMap = true;',
      ].join('\n'),
    );

    source = replaceExact(
      source,
      'exp-sms-export-fastmap',
      '    exports2.mapSourcePosition = mapSourcePosition;',
      '    exports2.mapSourcePosition = mapSourcePosition;\n    exports2._fastMapPosition = __mwFastMapPosition;',
    );

    return source;
  }

  const prototype = Module.prototype as Module & { _compile(content: string, filename: string): unknown };
  const origCompile = prototype._compile;
  prototype._compile = function millwrightCompile(content: string, filename: string) {
    const normalized = filename.includes('\\') ? filename.replaceAll('\\', '/') : filename;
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
      patcher = cacheDir ? cachedCoreBundle : patchCoreBundleJs;
    } else if (normalized.endsWith('/playwright-core/lib/utilsBundle.js')) {
      patcher = patchUtilsBundleJs;
    }
    if (!patcher) {
      return origCompile.call(this, content, filename);
    }
    const patched = patcher(content, filename);
    return origCompile.call(this, patched, filename);
  };
}
