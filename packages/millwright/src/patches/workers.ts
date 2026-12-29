import { replaceExact } from './exact.js';
import { asyncContextPath, warmPoolPath } from './runtime.js';

const prelude = `const __bwAsyncCtx = require(${JSON.stringify(asyncContextPath)});\n`;

export function patchGlobalsJs(source: string) {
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

export function patchExpectJs(source: string) {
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
export function patchCommonIndexJs(source: string) {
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
export function patchWorkerProcessEntryJs(source: string, lifecycle: boolean, stepStacks: boolean) {
  if (lifecycle) {
    source = replaceExact(
      source,
      'warm-test-start',
      'entries.delete(tests[i].id);',
      `entries.delete(tests[i].id);\n        require(${JSON.stringify(warmPoolPath)}).warmContextPool.testStarted();`,
    );
  }

  if (stepStacks) {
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
