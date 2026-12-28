import type { ExitCode, HostCommand, HostEvent, PackStats, RunnerParams, WorkerMain, WorkerStore } from './types/contracts.js';

type WorkerFactory = (params: RunnerParams) => WorkerMain;
declare global {
  var __MILLWRIGHT_CAPTURE_WORKER_CREATE__: boolean;
  var __MILLWRIGHT_WORKER_CREATE__: WorkerFactory | undefined;
}
interface WorkerEntry {
  entryScript: string;
  startingEnv: NodeJS.ProcessEnv;
  store: WorkerStore | null;
  exited: boolean;
}

// Child worker-host entrypoint for Millwright's Option B `M x K` Hybrid Node Sharding.
//
// Each child host is a normal OS Node process forked by the single Playwright coordinator.
// Inside this host, K logical virtual workers share one loaded Playwright runtime and one
// local pooled Chromium root over CDP pipes, multiplexed over a single Node IPC channel.

import fs = require('node:fs');

// Apply Millwright's in-memory Playwright patches BEFORE loading @playwright/test
require('../src/patchLoader.js');
require('@playwright/test');

import {
  workerStorage,
  VirtualWorkerExitError,
  installProcessHooks,
  sharedBrowserPool,
} from './asyncContext.js';
import { warmContextPool } from './warmPool.js';
const { v8CodeCachePool }: { v8CodeCachePool: { closeAll(): Promise<void> } } = require('../src/v8CodeCachePool.js');
const { packedRendererPool }: { packedRendererPool: { getStats(): PackStats; closeAll(): Promise<void> } } = require('../src/packedRendererPool.js');

installProcessHooks();

const sharedBrowserRootCount = Number(process.env.MILLWRIGHT_SHARED_BROWSER_ROOTS || '1');
const expectedCoordPid = Number(process.env.MILLWRIGHT_COORD_PID || '0');

let nextCtrlReqId = 1;
const pendingCtrlAcks = new Map<number, { resolve(): void; reject(err: Error): void }>();

function safeIpcSend(payload: HostEvent) {
  try {
    if (process.connected && typeof process.send === 'function') {
      process.send(payload);
      return true;
    }
  } catch {}
  return false;
}

// Expose coordinator control bridge so packedRendererPool & v8CodeCachePool stay decoupled from IPC details
globalThis.__MILLWRIGHT_HOST_BRIDGE__ = {
  hostId: Number(process.env.MILLWRIGHT_WORKER_HOST_ID || '0'),
  hostGen: Number(process.env.MILLWRIGHT_WORKER_HOST_GEN || '1'),
  registerSyntheticOriginAsync(syntheticHost, realHost) {
    return new Promise<void>((resolve, reject) => {
      const reqId = nextCtrlReqId++;
      const timer = setTimeout(() => {
        pendingCtrlAcks.delete(reqId);
        reject(new Error(`[millwright] Timed out waiting for coordinator synReg ack for ${syntheticHost}`));
      }, 10000);
      timer.unref?.();
      pendingCtrlAcks.set(reqId, {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      if (!safeIpcSend({ __mw: 'ctrl', op: 'synReg', reqId, syntheticHost, realHost })) {
        clearTimeout(timer);
        pendingCtrlAcks.delete(reqId);
        reject(new Error('[millwright] Coordinator IPC channel disconnected during synReg'));
      }
    });
  },
  unregisterSyntheticOrigin(syntheticHost) {
    safeIpcSend({ __mw: 'ctrl', op: 'synUnreg', syntheticHost });
  },
  notifyV8DirAdd(dir) {
    safeIpcSend({ __mw: 'ctrl', op: 'v8DirAdd', dir });
  },
  notifyV8DirDel(dir) {
    safeIpcSend({ __mw: 'ctrl', op: 'v8DirDel', dir });
  },
};

let cachedWorkerFactory: WorkerFactory | undefined;
function getWorkerFactory(entryScript: string) {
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
    throw new Error('[millwright] workerHostEntry failed to capture WorkerMain factory');
  }
  return cachedWorkerFactory;
}

// vwId -> { entryScript, startingEnv, store, exited }
const activeWorkers = new Map<number, WorkerEntry>();

function finishVirtualWorker(vwId: number, code: ExitCode, signal: NodeJS.Signals | null = null) {
  const entry = activeWorkers.get(vwId);
  if (!entry || entry.exited)
    return;
  entry.exited = true;
  if (entry.store)
    entry.store.exited = true;
  activeWorkers.delete(vwId);
  safeIpcSend({ __mw: 'vwExit', vwId, code, signal });
}

function emitProducedEnv(vwId: number, entry: WorkerEntry) {
  const store = entry.store;
  if (!store || entry.exited)
    return;
  const producedEnv: [string, string | null][] = [];
  for (const key of Object.keys(store.envOverlay)) {
    if (entry.startingEnv[key] !== store.envOverlay[key])
      producedEnv.push([key, store.envOverlay[key] ?? null]);
  }
  safeIpcSend({ __mw: 'vwMsg', vwId, msg: { method: '__env_produced__', params: producedEnv } });
}

let shuttingDown = false;
async function teardownAndExit(code = 0, sendAck = false) {
  if (shuttingDown)
    return;
  shuttingDown = true;

  // Hard force-exit guard so a wedged Chromium close cannot leave an orphan host process
  const forceTimer = setTimeout(() => {
    process.exit(code || 1);
  }, 3500);
  forceTimer.unref?.();

  const stats = packedRendererPool.getStats();
  try {
    await warmContextPool.drainAll().catch(() => {});
    await packedRendererPool.closeAll().catch(() => {});
    await v8CodeCachePool.closeAll().catch(() => {});
    await sharedBrowserPool.closeAll().catch(() => {});
  } finally {
    clearTimeout(forceTimer);
    if (sendAck && process.connected && typeof process.send === 'function') {
      const exitFallback = setTimeout(() => process.exit(code), 250);
      exitFallback.unref?.();
      try {
        process.send({ __mw: 'shutdownAck', stats } satisfies HostEvent, undefined, undefined, () => {
          clearTimeout(exitFallback);
          process.exit(code);
        });
      } catch {
        clearTimeout(exitFallback);
        process.exit(code);
      }
    } else {
      process.exit(code);
    }
  }
}

// Kernel EOF on parent death (including SIGKILL) triggers 'disconnect' immediately
process.on('disconnect', () => {
  void teardownAndExit(0, false);
});

// Belt-and-suspenders parent-PID watchdog in case parent dies and reparents this host
if (expectedCoordPid > 0) {
  const ppidWatch = setInterval(() => {
    if (process.ppid !== expectedCoordPid) {
      clearInterval(ppidWatch);
      void teardownAndExit(0, false);
    }
  }, 1000);
  ppidWatch.unref?.();
}

process.on('message', (packet: HostCommand) => {
  if (!packet || typeof packet !== 'object')
    return;

  if (packet.__mw === 'ctrlAck') {
    const waiter = pendingCtrlAcks.get(packet.reqId);
    if (waiter) {
      pendingCtrlAcks.delete(packet.reqId);
      if (packet.ok) waiter.resolve();
      else waiter.reject(new Error(packet.error || 'coordinator control error'));
    }
    return;
  }

  if (packet.__mw === 'shutdown') {
    void teardownAndExit(0, true);
    return;
  }

  if (packet.__mw === 'vwSpawn') {
    const startingEnv = { ...process.env };
    for (const [k, v] of Object.entries(packet.envDiff || {})) {
      startingEnv[k] = v === null ? undefined : v;
    }
    activeWorkers.set(packet.vwId, {
      entryScript: packet.entryScript,
      startingEnv,
      store: null,
      exited: false,
    });
    return;
  }

  if (packet.__mw === 'vwKill') {
    finishVirtualWorker(packet.vwId, null, packet.signal || 'SIGTERM');
    return;
  }

  if (packet.__mw === 'vwMsg') {
    const vwId = packet.vwId;
    const message = packet.msg;
    const entry = activeWorkers.get(vwId);
    if (!entry || entry.exited || !message)
      return;

    if (message.method === '__init__') {
      const { processParams, runnerParams } = message.params;
      if (runnerParams?.artifactsDir) {
        try { fs.chmodSync(runnerParams.artifactsDir, 0o700); } catch {}
      }
      const createWorker = getWorkerFactory(entry.entryScript);
      const { setTimeOrigin } = require('playwright-core/lib/coreBundle').iso;
      setTimeOrigin(processParams.timeOrigin);

      const store: WorkerStore = {
        workerIndex: runnerParams.workerIndex,
        parallelIndex: runnerParams.parallelIndex,
        sharedBrowserRootCount,
        envOverlay: {
          ...entry.startingEnv,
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
          if (store.exited || entry.exited)
            return;
          safeIpcSend({ __mw: 'vwMsg', vwId, msg });
        },
        crashWithExit: (code) => {
          finishVirtualWorker(vwId, code, null);
        },
      };
      entry.store = store;

      workerStorage.run(store, () => {
        store.workerMain = createWorker(runnerParams);
      });
      return;
    }

    const store = entry.store;
    if (!store || store.exited)
      return;

    if (message.method === '__stop__') {
      workerStorage.run(store, async () => {
        try {
          await store.workerMain?.gracefullyClose().catch(() => {});
          emitProducedEnv(vwId, entry);
        } catch (err) {
          if (!(err instanceof VirtualWorkerExitError)) {
            // Ignore teardown noise on graceful stop
          }
        } finally {
          finishVirtualWorker(vwId, 0, null);
        }
      });
      return;
    }

    if (message.method === '__dispatch__') {
      const { id, method, params } = message.params;
      workerStorage.run(store, async () => {
        try {
          if (!store.workerMain) throw new Error('Worker not initialized');
          const result = await store.workerMain[method](params);
          if (!store.exited && !entry.exited) {
            store.sendToHost({ method: '__dispatch__', params: { id, result } });
          }
        } catch (err) {
          if (err && typeof err === 'object' && 'isMillwrightVirtualExit' in err && err.isMillwrightVirtualExit)
            return;
          if (!store.exited && !entry.exited) {
            store.sendToHost({
              method: '__dispatch__',
              params: {
                id,
                error: {
                  message: err instanceof Error ? err.message : String(err),
                  stack: err instanceof Error ? err.stack : undefined,
                },
              },
            });
          }
        }
      });
    }
  }
});

safeIpcSend({ __mw: 'hostReady', pid: process.pid });
