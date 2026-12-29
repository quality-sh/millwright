import type { WorkerCommand } from './types/contracts.js';
import { EventEmitter } from 'node:events';
import { parentPort, workerData as data } from 'node:worker_threads';
import './patchLoader.js';

interface ThreadData {
  browserEndpoints?: string[];
  entryScript: string;
}

function isThreadData(value: unknown): value is ThreadData {
  if (!value || typeof value !== 'object' || !('entryScript' in value) || typeof value.entryScript !== 'string') {
    return false;
  }
  if (!('browserEndpoints' in value)) {
    return true;
  }
  return (
    Array.isArray(value.browserEndpoints) &&
    value.browserEndpoints.every((endpoint: unknown) => typeof endpoint === 'string')
  );
}

const workerData: unknown = data;
if (!isThreadData(workerData)) {
  throw new Error('Invalid worker thread data');
}
if (!parentPort) {
  throw new Error('[millwright] workerThreadEntry.js must be executed inside worker_threads.Worker');
}

const SIGNAL_EVENTS = new Set([
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'SIGQUIT',
  'SIGBREAK',
  'SIGUSR1',
  'SIGUSR2',
  'SIGPIPE',
]);
const signalSink = new EventEmitter();
for (const method of [
  'on',
  'once',
  'off',
  'addListener',
  'removeListener',
  'prependListener',
  'prependOnceListener',
] as const) {
  const emitter: EventEmitter = process;
  const original = emitter[method].bind(emitter);
  emitter[method] = function patchedSignalMethod(
    this: EventEmitter,
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ) {
    if (typeof event === 'string' && SIGNAL_EVENTS.has(event)) {
      signalSink[method](event, listener);
      return process;
    }
    return original(event, listener);
  };
}

const port = parentPort;
process.send = function virtualSend(
  message: unknown,
  _sendHandle?: unknown,
  _options?: unknown,
  callback?: (error: Error | null) => void,
) {
  try {
    port.postMessage(message);
    if (typeof callback === 'function') {
      process.nextTick(callback, null);
    }
    return true;
  } catch (err) {
    if (typeof callback === 'function') {
      process.nextTick(callback, err);
    }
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

module.require(workerData.entryScript);
