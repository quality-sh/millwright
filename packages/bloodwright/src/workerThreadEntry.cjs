'use strict';

// Bloodwright Virtual Worker Thread Entry.
// Runs Playwright's real workerProcessEntry.js inside an isolated V8 worker_threads.Worker:
// - Separate ESM/CJS module cache (module-level state like `let counter = 0` is 100% isolated)
// - Separate process.env (TEST_WORKER_INDEX, TEST_PARALLEL_INDEX, PW_TEST_CONNECT_WS_ENDPOINT)
// - Contained process.exit(code) (terminates only this worker thread, never the coordinator or sibling slots)
// - Bridges parentPort <-> process.send / process.on('message')

const { EventEmitter } = require('node:events');
const { parentPort, workerData } = require('node:worker_threads');

if (!parentPort) {
  throw new Error('[bloodwright] workerThreadEntry.cjs must be executed inside worker_threads.Worker');
}

// 1. Install Bloodwright's in-memory Provenance patches inside this V8 isolate BEFORE loading Playwright.
require('./patchLoader.cjs');

// 2. Make POSIX signal listener calls safe inside worker_threads (Node throws ERR_WORKER_UNSUPPORTED_OPERATION on process.on('SIGINT')).
const SIGNAL_EVENTS = new Set([
  'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGBREAK', 'SIGUSR1', 'SIGUSR2', 'SIGPIPE',
]);
const signalSink = new EventEmitter();
for (const method of ['on', 'once', 'off', 'addListener', 'removeListener', 'prependListener', 'prependOnceListener']) {
  const original = process[method];
  if (typeof original !== 'function') continue;
  process[method] = function patchedSignalMethod(event, ...args) {
    if (typeof event === 'string' && SIGNAL_EVENTS.has(event)) {
      signalSink[method](event, ...args);
      return process;
    }
    return original.call(this, event, ...args);
  };
}

// 3. Bridge IPC protocol between parentPort and process.send / process.on('message').
process.send = function virtualSend(message, _sendHandle, _options, callback) {
  try {
    parentPort.postMessage(message);
    if (typeof callback === 'function')
      process.nextTick(callback, null);
    return true;
  } catch (err) {
    if (typeof callback === 'function')
      process.nextTick(callback, err);
    return false;
  }
};
Object.defineProperty(process, 'connected', {
  configurable: true,
  enumerable: true,
  get() {
    return true;
  },
});

parentPort.on('message', (message) => {
  // When __init__ arrives, assign this virtual worker slot to its pooled Chromium root (unless user already configured one).
  if (message && message.method === '__init__' && message.params && message.params.runnerParams) {
    const endpoints = workerData.browserEndpoints || [];
    const parallelIndex = message.params.runnerParams.parallelIndex ?? 0;
    if (endpoints.length > 0 && !process.env.PW_TEST_CONNECT_WS_ENDPOINT) {
      const assignedEndpoint = endpoints[parallelIndex % endpoints.length];
      process.env.PW_TEST_CONNECT_WS_ENDPOINT = assignedEndpoint;
    }
  }
  process.emit('message', message);
});

parentPort.on('close', () => {
  process.emit('disconnect');
});

// 4. Boot Playwright's real workerProcessEntry.js inside this isolated worker thread.
require(workerData.entryScript);
