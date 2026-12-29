import { constants } from 'node:os';
import type { ExitCode, WorkerCommand, WorkerStore } from './types/contracts.js';
import child_process from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import './patchLoader.js';
import '@playwright/test';
import { workerStorage, restrictArtifacts, setWorkerTimeOrigin, installProcessHooks } from './asyncContext.js';
import { workerHostPool } from './workerHostPool.js';

declare global {
  var __MILLWRIGHT_COORDINATOR_INSTALLED__: boolean | undefined;
}

interface VirtualProcess {
  kill(signal?: NodeJS.Signals | number): boolean;
}

if (!globalThis.__MILLWRIGHT_COORDINATOR_INSTALLED__) {
  globalThis.__MILLWRIGHT_COORDINATOR_INSTALLED__ = true;

  const isolationMode = process.env.MILLWRIGHT_WORKER_ISOLATION || 'virtual';
  const sharedBrowserRootCount = Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS || '1');
  function readEndpoints(): string[] {
    try {
      const endpoints: unknown = JSON.parse(process.env.MILLWRIGHT_BROWSER_ENDPOINTS ?? '[]');
      if (!Array.isArray(endpoints)) {
        return [];
      }
      return endpoints.filter((endpoint: unknown): endpoint is string => typeof endpoint === 'string');
    } catch {
      return [];
    }
  }
  const browserEndpoints = readEndpoints();

  const workerThreadEntryPath = path.join(__dirname, 'workerThreadEntry.js');
  const patchLoaderPath = path.join(__dirname, 'patchLoader.js');

  if (isolationMode === 'virtual') {
    installProcessHooks();
  }

  const virtualWorkersByPid = new Map<number, VirtualProcess>();
  let nextSyntheticPid = -1000001;
  workerHostPool.attachVirtualRegistry(virtualWorkersByPid, () => nextSyntheticPid--);

  const origProcessKill = process.kill.bind(process);
  process.kill = function millwrightProcessKill(pid, signal) {
    if (typeof pid === 'number' && virtualWorkersByPid.has(pid)) {
      const virtualProc = virtualWorkersByPid.get(pid);
      if (typeof signal === 'string' && !isSignal(signal)) {
        throw new TypeError(`Unknown signal: ${signal}`);
      }
      virtualProc!.kill(signal);
      return true;
    }
    return origProcessKill(pid, signal);
  };

  let cachedWorkerFactory: typeof globalThis.__MILLWRIGHT_WORKER_CREATE__;
  function getInProcessWorkerFactory(entryScript: string) {
    if (cachedWorkerFactory) {
      return cachedWorkerFactory;
    }
    globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__ = true;
    try {
      module.require(entryScript);
    } finally {
      globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__ = false;
    }
    cachedWorkerFactory = globalThis.__MILLWRIGHT_WORKER_CREATE__;
    if (typeof cachedWorkerFactory !== 'function') {
      throw new Error('[millwright] Failed to capture WorkerMain factory from workerProcessEntry.js');
    }
    return cachedWorkerFactory;
  }

  // @provenance rule: rule_mw_virtual_produced_env
  class AsyncVirtualWorkerProcess extends EventEmitter {
    readonly pid: number;
    killed: boolean;
    exitCode: ExitCode;
    signalCode: NodeJS.Signals | null;
    stdout: null;
    stderr: null;
    private readonly _entryScript: string;
    private readonly _startingEnv: NodeJS.ProcessEnv;
    _store: WorkerStore | null;

    constructor(entryScript: string, options: child_process.ForkOptions = {}) {
      super();
      this.pid = nextSyntheticPid--;
      this.killed = false;
      this.exitCode = null;
      this.signalCode = null;
      this.stdout = null;
      this.stderr = null;
      this._entryScript = entryScript;
      this._startingEnv = { ...(options.env || {}) };
      this._store = null;

      virtualWorkersByPid.set(this.pid, this);

      process.nextTick(() => {
        if (!this.killed && this.exitCode === null) {
          this.emit('message', { method: 'ready' });
        }
      });
    }

    _finishExit(code: ExitCode, signal: NodeJS.Signals | null = null) {
      if (this.exitCode !== null) {
        return;
      }
      if (this._store) {
        this._store.exited = true;
      }
      this.exitCode = code;
      this.signalCode = signal;
      virtualWorkersByPid.delete(this.pid);
      process.nextTick(() => {
        this.emit('exit', code, signal);
      });
    }

    _emitProducedEnv(store: WorkerStore) {
      const producedEnv = [];
      for (const key of Object.keys(store.envOverlay)) {
        if (this._startingEnv[key] !== store.envOverlay[key]) {
          producedEnv.push([key, store.envOverlay[key] ?? null]);
        }
      }
      if (!store.exited && this.exitCode === null) {
        this.emit('message', { method: '__env_produced__', params: producedEnv });
      }
    }

    send(message: WorkerCommand) {
      if (this.killed || this.exitCode !== null) {
        return false;
      }

      if (message.method === '__init__') {
        const { processParams, runnerParams } = message.params;
        restrictArtifacts(runnerParams.artifactsDir);

        const createWorker = getInProcessWorkerFactory(this._entryScript);
        setWorkerTimeOrigin(processParams.timeOrigin);

        const store: WorkerStore = {
          workerIndex: runnerParams.workerIndex,
          parallelIndex: runnerParams.parallelIndex,
          sharedBrowserRootCount,
          envOverlay: {
            ...this._startingEnv,
            TEST_WORKER_INDEX: String(runnerParams.workerIndex),
            TEST_PARALLEL_INDEX: String(runnerParams.parallelIndex),
          },
          currentTestInfo: null,
          currentFileSuite: undefined,
          isWorkerProcess: true,
          expectConfig: null,
          cachedFileSuites: new Map(),
          workerMain: null,
          exited: false,
          sendToHost: (msg) => {
            if (store.exited || this.exitCode !== null) {
              return;
            }
            process.nextTick(() => {
              if (!store.exited && this.exitCode === null) {
                this.emit('message', msg);
              }
            });
          },
          crashWithExit: (code) => {
            this._finishExit(code, null);
          },
        };
        this._store = store;

        workerStorage.run(store, () => {
          store.workerMain = createWorker(runnerParams);
        });
        return true;
      }

      if (!this._store || this._store.exited) {
        return false;
      }

      const store = this._store;

      if (message.method === '__stop__') {
        void workerStorage.run(store, async () => {
          try {
            await store.workerMain?.gracefullyClose().catch(() => {});
            this._emitProducedEnv(store);
          } catch {
            return;
          } finally {
            this._finishExit(0, null);
          }
        });
        return true;
      }

      if (message.method === '__dispatch__') {
        const { id, method, params } = message.params;
        void workerStorage.run(store, async () => {
          try {
            const result = await store.workerMain![method](params);
            if (!store.exited) {
              store.sendToHost({ method: '__dispatch__', params: { id, result } });
            }
          } catch (error) {
            if (error instanceof Error && 'isMillwrightVirtualExit' in error && error.isMillwrightVirtualExit) {
              return;
            }
            if (!store.exited) {
              store.sendToHost({
                method: '__dispatch__',
                params: {
                  id,
                  error: {
                    message: error instanceof Error ? error.message : String(error),
                    stack: error instanceof Error ? error.stack : undefined,
                  },
                },
              });
            }
          }
        });
        return true;
      }

      return true;
    }

    kill(signal?: NodeJS.Signals | number) {
      if (this.killed) {
        return true;
      }
      this.killed = true;
      const sig = typeof signal === 'string' ? signal : 'SIGTERM';
      this._finishExit(null, sig);
      return true;
    }
  }

  class ThreadVirtualWorkerProcess extends EventEmitter {
    readonly pid: number;
    killed: boolean;
    exitCode: ExitCode;
    signalCode: NodeJS.Signals | null;
    private readonly _worker: Worker;
    readonly stdout: Worker['stdout'];
    readonly stderr: Worker['stderr'];

    constructor(entryScript: string, options: child_process.ForkOptions = {}) {
      super();
      this.pid = nextSyntheticPid--;
      this.killed = false;
      this.exitCode = null;
      this.signalCode = null;

      const env = { ...(options.env || process.env) };
      this._worker = new Worker(workerThreadEntryPath, {
        env,
        stdout: true,
        stderr: true,
        workerData: {
          entryScript,
          browserEndpoints,
        },
      });
      this.stdout = this._worker.stdout;
      this.stderr = this._worker.stderr;
      virtualWorkersByPid.set(this.pid, this);

      this._worker.on('message', (msg: unknown) => this.emit('message', msg));
      this._worker.on('error', (err) => this.emit('error', err));
      this._worker.on('exit', (code) => {
        virtualWorkersByPid.delete(this.pid);
        this.exitCode = code;
        this.emit('exit', code, this.signalCode);
      });
    }

    send(message: WorkerCommand) {
      if (this.killed || this.exitCode !== null) {
        return false;
      }
      if (message.method === '__init__') {
        restrictArtifacts(message.params.runnerParams.artifactsDir);
      }
      try {
        this._worker.postMessage(message);
        return true;
      } catch {
        return false;
      }
    }

    kill(signal?: NodeJS.Signals | number) {
      if (this.killed) {
        return true;
      }
      this.killed = true;
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      void this._worker.terminate().catch(() => {});
      return true;
    }
  }

  const origFork = child_process.fork.bind(child_process);
  child_process.fork = new Proxy(origFork, {
    apply(
      _target,
      _receiver,
      [modulePath, argsOrOptions, maybeOptions]: [
        string | URL,
        (string[] | child_process.ForkOptions)?,
        child_process.ForkOptions?,
      ],
    ) {
      const normalized = String(modulePath || '').replace(/\\/g, '/');
      const isWorkerEntry = normalized.endsWith('/worker/workerProcessEntry.js');

      const workerOptions = (Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions) ?? {};
      if (isWorkerEntry && isolationMode === 'virtual') {
        if (workerHostPool.isSharded()) {
          return workerHostPool.spawnVirtualWorker(String(modulePath), workerOptions);
        }
        return new AsyncVirtualWorkerProcess(String(modulePath), workerOptions);
      }
      if (isWorkerEntry && isolationMode === 'thread') {
        return new ThreadVirtualWorkerProcess(String(modulePath), workerOptions);
      }

      const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
      const options = { ...workerOptions };
      if (isWorkerEntry) {
        return forkWorker(modulePath, args, options);
      }

      return Array.isArray(argsOrOptions) ? origFork(modulePath, args, options) : origFork(modulePath, options);
    },
  });
  function forkWorker(modulePath: string | URL, args: string[], options: child_process.ForkOptions) {
    const env = { ...(options.env || process.env) };
    const existingNodeOpts = env.NODE_OPTIONS || '';
    const requireFlag = `--require ${patchLoaderPath}`;
    if (!existingNodeOpts.includes(patchLoaderPath)) {
      env.NODE_OPTIONS = existingNodeOpts ? `${existingNodeOpts} ${requireFlag}` : requireFlag;
    }
    options.env = env;
    const child = origFork(modulePath, args, options);
    child.send = new Proxy(child.send.bind(child), {
      apply(target, receiver, args: unknown[]): boolean {
        const message = args[0];
        if (isWorkerInit(message)) {
          restrictArtifacts(message.params.runnerParams.artifactsDir);
        }
        return Boolean(Reflect.apply(target, receiver, args));
      },
    });
    return child;
  }
}

function isSignal(value: string): value is NodeJS.Signals {
  return Object.hasOwn(constants.signals, value);
}

function isWorkerInit(value: unknown): value is Extract<WorkerCommand, { method: '__init__' }> {
  return (
    !!value &&
    typeof value === 'object' &&
    'method' in value &&
    value.method === '__init__' &&
    'params' in value &&
    !!value.params &&
    typeof value.params === 'object' &&
    'runnerParams' in value.params &&
    !!value.params.runnerParams
  );
}
