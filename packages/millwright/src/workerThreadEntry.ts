import type { WorkerCommand } from './types/contracts.js';
// Millwright Virtual Worker Thread Entry.
// Runs Playwright's real workerProcessEntry.js inside an isolated V8 worker_threads.Worker:
// - Separate ESM/CJS module cache (module-level state like `let counter = 0` is 100% isolated)
// - Separate process.env (TEST_WORKER_INDEX, TEST_PARALLEL_INDEX, PW_TEST_CONNECT_WS_ENDPOINT)
// - Contained process.exit(code) (terminates only this worker thread, never the coordinator or sibling slots)
// - Bridges parentPort <-> process.send / process.on('message')

import { EventEmitter } from 'node:events';
import { parentPort, workerData as data } from 'node:worker_threads';

const workerData: { browserEndpoints?: string[]; entryScript: string } = data;
if (!parentPort) {
  throw new Error('[millwright] workerThreadEntry.js must be executed inside worker_threads.Worker');
}

// 1. Install Millwright's in-memory Provenance patches inside this V8 isolate BEFORE loading Playwright.
require('../src/patchLoader.js');

// 2. Make POSIX signal listener calls safe inside worker_threads (Node throws ERR_WORKER_UNSUPPORTED_OPERATION on process.on('SIGINT')).
const SIGNAL_EVENTS = new Set([
  'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGBREAK', 'SIGUSR1', 'SIGUSR2', 'SIGPIPE',
]);
const signalSink = new EventEmitter();
for (const method of ['on', 'once', 'off', 'addListener', 'removeListener', 'prependListener', 'prependOnceListener'] as const) {
  const emitter: EventEmitter = process;
  const original = emitter[method];
  if (typeof original !== 'function') continue;
  emitter[method] = function patchedSignalMethod(this: EventEmitter, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (typeof event === 'string' && SIGNAL_EVENTS.has(event)) {
      signalSink[method](event, listener);
      return process;
    }
    return original.call(this, event, listener);
  };
}

// 3. Bridge IPC protocol between parentPort and process.send / process.on('message').
const port = parentPort;
process.send = function virtualSend(message: unknown, _sendHandle?: unknown, _options?: unknown, callback?: (error: Error | null) => void) {
  try {
    port.postMessage(message);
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

parentPort.on('message', (message: WorkerCommand) => {
  // When __init__ arrives, assign this virtual worker slot to its pooled Chromium root (unless user already configured one).
  if (message && message.method === '__init__' && message.params && message.params.runnerParams) {
    const endpoints = workerData.browserEndpoints || [];
    const parallelIndex = message.params.runnerParams.parallelIndex ?? 0;
    if (endpoints.length > 0 && !process.env.PW_TEST_CONNECT_WS_ENDPOINT) {
      const assignedEndpoint = endpoints[parallelIndex % endpoints.length];
      process.env.PW_TEST_CONNECT_WS_ENDPOINT = assignedEndpoint;
    }
  }
  (process as EventEmitter).emit('message', message);
});

parentPort.on('close', () => {
  process.emit('disconnect');
});

// 4. Boot Playwright's real workerProcessEntry.js inside this isolated worker thread.
require(workerData.entryScript);
