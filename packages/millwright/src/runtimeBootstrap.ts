import type { ExitCode, WorkerCommand, WorkerStore } from './types/contracts.js';
declare global {
  var __MILLWRIGHT_COORDINATOR_INSTALLED__: boolean | undefined;
}
interface VirtualProcess {
  kill(signal?: NodeJS.Signals | number): boolean;
}

// Coordinator-side runtime bootstrap.
// Supports 3 worker isolation modes via MILLWRIGHT_WORKER_ISOLATION:
// - 'virtual' (default): single-isolate AsyncLocalStorage virtual workers sharing ONE loaded Playwright
//   runtime + lazy in-process CDP-pipe pooled Chromium roots (~4x lower RAM, ~2-3x faster on 2 vCPU)
// - 'thread': worker_threads.Worker V8-isolate workers + pooled loopback BrowserServer roots
// - 'process': real OS child_process.fork workers (opt-in fallback for process.chdir() / native isolation)

import child_process = require('node:child_process');
import { EventEmitter } from 'node:events';
import fs = require('node:fs');
import path = require('node:path');
import { Worker } from 'node:worker_threads';

// Apply in-memory Provenance patches BEFORE any Playwright module is loaded.
require('./patchLoader.js');
// Pre-load @playwright/test through our patched Module._compile so Playwright's
// ESM loader hook later reuses the already-patched cached module instances.
require('@playwright/test');

import {
  workerStorage,
  VirtualWorkerExitError,
  installProcessHooks,
} from './asyncContext.js';
import { workerHostPool } from './workerHostPool.js';

if (!globalThis.__MILLWRIGHT_COORDINATOR_INSTALLED__) {
  globalThis.__MILLWRIGHT_COORDINATOR_INSTALLED__ = true;

  const isolationMode = process.env.MILLWRIGHT_WORKER_ISOLATION || 'virtual';
  const sharedBrowserRootCount = Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS || '1');
  const browserEndpoints: string[] = (() => {
    try {
      const raw = process.env.MILLWRIGHT_BROWSER_ENDPOINTS;
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })();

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
      virtualProc!.kill(signal as NodeJS.Signals | number | undefined);
      return true;
    }
    return origProcessKill(pid, signal);
  };

  let cachedWorkerFactory: typeof globalThis.__MILLWRIGHT_WORKER_CREATE__;
  function getInProcessWorkerFactory(entryScript: string) {
    if (cachedWorkerFactory)
      return cachedWorkerFactory;
    globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__ = true;
    try {
      require(entryScript);
    } finally {
      globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__ = false;
    }
    cachedWorkerFactory = globalThis.__MILLWRIGHT_WORKER_CREATE__;
    if (typeof cachedWorkerFactory !== 'function') {
      throw new Error('[millwright] Failed to capture WorkerMain factory from workerProcessEntry.js');
    }
    return cachedWorkerFactory;
  }

  // Mode 1 (default): Single-isolate AsyncLocalStorage virtual worker
  // @provenance rule: rule_mw_virtual_produced_env
  class AsyncVirtualWorkerProcess extends EventEmitter {
    pid;
    killed;
    exitCode: ExitCode;
    signalCode: NodeJS.Signals | null;
    stdout: null;
    stderr: null;
    _entryScript;
    _startingEnv;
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

      // Emit 'ready' on next tick, matching ProcessHost's startRunner handshake
      process.nextTick(() => {
        if (!this.killed && this.exitCode === null) {
          this.emit('message', { method: 'ready' });
        }
      });
    }

    _finishExit(code: ExitCode, signal: NodeJS.Signals | null = null) {
      if (this.exitCode !== null)
        return;
      if (this._store)
        this._store.exited = true;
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
        if (this._startingEnv[key] !== store.envOverlay[key])
          producedEnv.push([key, store.envOverlay[key] ?? null]);
      }
      if (!store.exited && this.exitCode === null) {
        this.emit('message', { method: '__env_produced__', params: producedEnv });
      }
    }

    send(message: WorkerCommand) {
      if (this.killed || this.exitCode !== null)
        return false;

      if (message.method === '__init__') {
        const { processParams, runnerParams } = message.params;
        // Tier-1 Security T1-18: owner-only 0700 artifactsDir
        if (runnerParams?.artifactsDir) {
          try { fs.chmodSync(runnerParams.artifactsDir, 0o700); } catch {}
        }

        const createWorker = getInProcessWorkerFactory(this._entryScript);
        const { setTimeOrigin }: { setTimeOrigin(origin: number): void } = require('playwright-core/lib/coreBundle').iso;
        setTimeOrigin(processParams.timeOrigin);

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
            if (store.exited || this.exitCode !== null)
              return;
            // Deliver asynchronously on microtask/nextTick so ProcessHost listeners behave identically to IPC
            process.nextTick(() => {
              if (!store.exited && this.exitCode === null)
                this.emit('message', msg);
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

      if (!this._store || this._store.exited)
        return false;

      const store = this._store;

      if (message.method === '__stop__') {
        workerStorage.run(store, async () => {
          try {
            await store.workerMain?.gracefullyClose().catch(() => {});
            this._emitProducedEnv(store);
          } catch (err) {
            if (!(err instanceof VirtualWorkerExitError)) {
              // Ignore teardown noise on exit
            }
          } finally {
            this._finishExit(0, null);
          }
        });
        return true;
      }

      if (message.method === '__dispatch__') {
        const { id, method, params } = message.params;
        workerStorage.run(store, async () => {
          try {
            const result = await store.workerMain![method](params);
            if (!store.exited) {
              store.sendToHost({ method: '__dispatch__', params: { id, result } });
            }
          } catch (error) {
            const err = error as Error & { isMillwrightVirtualExit?: boolean };
            if (err && err.isMillwrightVirtualExit)
              return;
            if (!store.exited) {
              store.sendToHost({
                method: '__dispatch__',
                params: {
                  id,
                  error: {
                    message: err?.message || String(err),
                    stack: err?.stack,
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
      if (this.killed)
        return true;
      this.killed = true;
      const sig = typeof signal === 'string' ? signal : 'SIGTERM';
      this._finishExit(null, sig);
      return true;
    }
  }

  // Mode 2: worker_threads.Worker V8-isolate virtual worker
  class ThreadVirtualWorkerProcess extends EventEmitter {
    pid;
    killed;
    exitCode: ExitCode;
    signalCode: NodeJS.Signals | null;
    _worker;
    stdout;
    stderr;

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
      if (this.killed || this.exitCode !== null)
        return false;
      if (message && message.method === '__init__' && message.params?.runnerParams?.artifactsDir) {
        try { fs.chmodSync(message.params.runnerParams.artifactsDir, 0o700); } catch {}
      }
      try {
        this._worker.postMessage(message);
        return true;
      } catch {
        return false;
      }
    }

    kill(signal?: NodeJS.Signals | number) {
      if (this.killed)
        return true;
      this.killed = true;
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      void this._worker.terminate().catch(() => {});
      return true;
    }
  }

  const origFork = child_process.fork.bind(child_process);
  child_process.fork = function millwrightFork(modulePath: string, argsOrOptions?: string[] | child_process.ForkOptions, maybeOptions?: child_process.ForkOptions) {
    const normalized = String(modulePath || '').replace(/\\/g, '/');
    const isWorkerEntry = normalized.endsWith('/worker/workerProcessEntry.js');

    if (isWorkerEntry && isolationMode === 'virtual') {
      const options = Array.isArray(argsOrOptions) ? (maybeOptions || {}) : (argsOrOptions || {});
      if (workerHostPool.isSharded())
        return workerHostPool.spawnVirtualWorker(modulePath, options);
      return new AsyncVirtualWorkerProcess(modulePath, options);
    }

    if (isWorkerEntry && isolationMode === 'thread') {
      const options = Array.isArray(argsOrOptions) ? (maybeOptions || {}) : (argsOrOptions || {});
      return new ThreadVirtualWorkerProcess(modulePath, options);
    }

    // Process fallback mode (or loaderProcessEntry)
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const options = Array.isArray(argsOrOptions) ? { ...(maybeOptions || {}) } : { ...(argsOrOptions || {}) };
    if (isWorkerEntry) {
      const env = { ...(options.env || process.env) };
      const existingNodeOpts = env.NODE_OPTIONS || '';
      const requireFlag = `--require ${patchLoaderPath}`;
      if (!existingNodeOpts.includes(patchLoaderPath)) {
        env.NODE_OPTIONS = existingNodeOpts ? `${existingNodeOpts} ${requireFlag}` : requireFlag;
      }
      options.env = env;
      const child = origFork(modulePath, args, options);
      const origSend = child.send.bind(child) as (message: WorkerCommand, ...rest: unknown[]) => boolean;
      child.send = function patchedChildSend(message: WorkerCommand, ...rest: unknown[]) {
        if (message && message.method === '__init__' && message.params?.runnerParams?.artifactsDir) {
          try { fs.chmodSync(message.params.runnerParams.artifactsDir, 0o700); } catch {}
        }
        return origSend(message, ...rest);
      } as typeof child.send;
      return child;
    }

    return Array.isArray(argsOrOptions) ? origFork(modulePath, args, options) : origFork(modulePath, options);
  } as typeof child_process.fork;
}
