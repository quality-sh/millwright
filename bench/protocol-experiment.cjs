'use strict';

// Only preloaded in selected benchmark arms. Playwright 1.62.1, Chromium pipe.
const Module = require('node:module');
const pipe = process.env.BENCH_PIPE;
const locator = process.env.BENCH_LOCATOR === '1';
const overlap = process.env.BENCH_WINDOW === '1';
const compile = Module.prototype._compile;

function replace(source, before, after) {
  const index = source.indexOf(before);
  if (index < 0 || index !== source.lastIndexOf(before))
    throw Error(`Unexpected Playwright bundle for protocol experiment: ${before}`);
  return source.replace(before, () => after);
}

function transport(source) {
  const send = 'this._pipeWrite.write(JSON.stringify(message));\n        this._pipeWrite.write("\\0");';
  if (pipe === 'one-write')
    return replace(source, send, `__mwWitness('single write'); this._pipeWrite.write(JSON.stringify(message) + "\\0");`);
  if (pipe !== 'cbor') throw Error(`Unknown benchmark pipe: ${pipe}`);
  const codec = process.env.BENCH_CODEC_PROFILE === '1' ? './crdtp-profile.cjs' : './crdtp.cjs';
  source = replace(source, 'chromeArguments.push("--remote-debugging-pipe");',
    'chromeArguments.push("--remote-debugging-pipe=cbor");');
  source = replace(source, 'new PipeTransport2(stdio[3], stdio[4])',
    'new PipeTransport2(stdio[3], stdio[4], prepared.browserArguments.includes("--remote-debugging-pipe=cbor"))');
  source = replace(source, 'PipeTransport2 = class {\n      constructor(pipeWrite, pipeRead) {', `
    PipeTransport2 = class {
      constructor(pipeWrite, pipeRead, binary) {
        if (binary) {
          this._binary = require(${JSON.stringify(require.resolve(codec))});
          this._dispatch = this._binary.createReader(decode => this._waitForNextTask(() => {
            if (!this.onmessage) return;
            const message = decode();
            __mwWitness('binary reply');
            this.onmessage.call(null, message);
          }));
        }`);
  return replace(source, send, `if (this._binary) {
          this._pipeWrite.write(this._binary.encode(message));
          return;
        }
        ${send}`);
}

// The locator's temporary object has only own data properties. Read them
// together, including the actual DOM node, without re-querying the selector.
// Public handles retain their normal asynchronous preview initialization.
// @provenance rule: rule_mw_render_input
function locatorResult(source) {
  source = replace(source, 'constructor(context2, objectId) {', 'constructor(context2, objectId, locatorPreview) {');
  source = replace(source, 'this._initializePreview().catch((e) => {',
    `if (locatorPreview !== undefined) this._setPreview("JSHandle@" + locatorPreview);
        else this._initializePreview().catch((e) => {`);
  const start = source.indexOf('const element4 = elements[0];', source.indexOf('async _retryWithProgressIfNotConnected('));
  const last = 'return { log: log3, success: !!element4, element: element4 };';
  const end = source.indexOf(last, start);
  if (start < 0 || end < start || end - start > 600) throw Error('Unexpected locator result');
  const original = source.slice(start, end);
  const withPreview = original.replace('let log3 = "";', 'const preview = element4 ? injected.previewNode(element4) : ""; let log3 = "";')
    .replace('${injected.previewNode(elements[0])}', '${preview}')
    .replace('${injected.previewNode(element4)}', '${preview}');
  source = replace(source, original + last, withPreview +
    'return { __proto__: null, log: log3, success: !!element4, element: element4, preview };');
  source = replace(source,
    'const { log: log2, success } = await progress3.race(result2.evaluate((r) => ({ log: r.log, success: r.success })));',
    `const context = result2._context;
          const fields = await progress3.race(context.raceAgainstContextDestroyed(
            context.delegate._client.send("Runtime.getProperties", {
              objectId: result2._objectId, ownProperties: true
            }).catch(rewriteError)
          )).finally(() => result2.dispose());
          if (fields.exceptionDetails)
            throw new JavaScriptErrorInEvaluate(getExceptionMessage(fields.exceptionDetails));
          const props = Object.fromEntries(fields.result.map(p => [p.name, p.value]));
          const log2 = props.log.value, success = props.success.value;`);
  return replace(source, `result2.dispose();
            return continuePolling;
          }
          const element3 = await progress3.race(result2.evaluateHandle((r) => r.element));
          result2.dispose();`,
    `return continuePolling;
          }
          if (props.element.subtype !== "node" || !props.element.objectId) throw Error("Expected locator node");
          __mwWitness("locator read");
          const element3 = new ElementHandle(context, props.element.objectId, props.preview.value);`);
}

// @provenance rule: rule_mw_render_geometry
function overlapWindow(source) {
  const init = 'async _initialize(hasUIWindow) {';
  source = replace(source, init, init + '\n        let pendingWindow;');
  const lookup = `const { windowId } = await this._client.send("Browser.getWindowForTarget");
            this._windowId = windowId;`;
  source = replace(source, lookup, `const ctx = this._crPage._browserContext;
            if (!ctx._browser.options.headful && !ctx._options.recordVideo &&
                !ctx.isPersistentContext() && !this._crPage._opener && this._isMainFrame()) {
              pendingWindow = this._client.send("Browser.getWindowForTarget")
                .then(({ windowId }) => { this._windowId = windowId; }, () => {});
            } else {
              ${lookup}
            }`);
  const viewport = 'if (this._isMainFrame())\n            promises2.push(this._updateViewport());';
  // Attach rejection handlers before yielding. Playwright's original Promise.all
  // still awaits the same promises and propagates the original errors.
  return replace(source, viewport, `if (pendingWindow) {
            __mwWitness("window overlap");
            for (const p of promises2) p.catch(() => {});
            await pendingWindow;
          }
          ${viewport}`);
}

Module.prototype._compile = function (source, filename) {
  if (filename.endsWith('/playwright-core/lib/coreBundle.js')) {
    if (pipe) source = transport(source);
    if (locator) source = locatorResult(source);
    if (overlap) source = overlapWindow(source);
    source = `const __mwSeen = new Set();
      function __mwWitness(name) {
        if (__mwSeen.has(name)) return;
        __mwSeen.add(name);
        process.stderr.write('[protocol] ' + name + '\\n');
      }\n` + source;
  }
  return compile.call(this, source, filename);
};
