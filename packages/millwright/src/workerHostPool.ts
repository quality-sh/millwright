import { restrictArtifacts } from './asyncContext.js';
import type {
  ExitCode,
  HostCommand,
  HostControl,
  HostEvent,
  WorkerCommand,
  WorkerEvent,
} from './types/contracts.js';
import child_process from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { sharedAssetProxy } from './assetCache.js';

interface HostSlot {
  hostId: number;
  hostGen: number;
  child: child_process.ChildProcess;
  ready: boolean;
  exited: boolean;
  shuttingDown: boolean;
  pendingQueue: HostCommand[];
  activeWorkers: Map<number, ShardedVirtualWorkerHandle>;
  syntheticHosts: Set<string>;
  v8Dirs: Set<string>;
  shutdownResolvers: (() => void)[];
}

const origFork = child_process.fork.bind(child_process);
const workerHostEntryPath = path.join(__dirname, 'workerHostEntry.js');

const VW_KILL_ESCALATE_MS = 5000;
const HOST_SHUTDOWN_TIMEOUT_MS = 5000;

function parseConfiguredNodeHosts(env = process.env) {
  const raw = env.MILLWRIGHT_NODE_HOSTS;
  if (!raw || raw === '1' || raw === 'auto') {
    return 1;
  }
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1) {
    return Math.min(n, 32);
  }
  return 1;
}

function partitionSoftRendererLimit(totalLimit: number, hostCount: number, hostId: number) {
  if (!totalLimit || totalLimit < 1) {
    return '';
  }
  const base = Math.floor(totalLimit / hostCount);
  const rem = totalLimit % hostCount;
  return String(Math.max(1, base + (hostId < rem ? 1 : 0)));
}

class ShardedVirtualWorkerHandle extends EventEmitter {
  killed = false;
  exitCode: ExitCode = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = null;
  stderr = null;
  readonly _startingEnv: NodeJS.ProcessEnv;
  _hostSlot: HostSlot | null = null;
  _vwId: number | null = null;
  _killTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly _pool: WorkerHostPool,
    readonly pid: number,
    readonly _entryScript: string,
    options?: child_process.ForkOptions,
  ) {
    super();
    this._startingEnv = { ...(options?.env || {}) };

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
    if (this._killTimer) {
      clearTimeout(this._killTimer);
      this._killTimer = null;
    }
    this.exitCode = code;
    this.signalCode = signal;
    if (this._hostSlot && this._vwId !== null) {
      this._hostSlot.activeWorkers.delete(this._vwId);
    }
    this._pool._onHandleExited(this.pid);
    process.nextTick(() => {
      this.emit('exit', code, signal);
    });
  }

  _deliverMessage(msg: WorkerEvent) {
    if (this.exitCode !== null) {
      return;
    }
    this.emit('message', msg);
  }

  private envDiff() {
    const envDiff: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(this._startingEnv)) {
      if (process.env[k] !== v) {
        envDiff[k] = v === undefined ? null : v;
      }
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in this._startingEnv)) {
        envDiff[k] = null;
      }
    }
    return envDiff;
  }
  send(message: WorkerCommand) {
    if (this.killed || this.exitCode !== null) {
      return false;
    }

    if (message.method === '__init__') {
      const runnerParams = message.params.runnerParams;
      restrictArtifacts(runnerParams.artifactsDir);
      const parallelIndex = Number.isInteger(runnerParams.parallelIndex) ? runnerParams.parallelIndex : 0;
      const hostId = parallelIndex % this._pool.getHostCount();
      const hostSlot = this._pool._getOrSpawnHost(hostId);
      const vwId = this._pool._nextVwId();
      this._hostSlot = hostSlot;
      this._vwId = vwId;
      hostSlot.activeWorkers.set(vwId, this);

      const envDiff = this.envDiff();

      this._pool._sendToHost(hostSlot, {
        __mw: 'vwSpawn',
        vwId,
        entryScript: this._entryScript,
        envDiff,
      });
      this._pool._sendToHost(hostSlot, {
        __mw: 'vwMsg',
        vwId,
        msg: message,
      });
      return true;
    }

    if (!this._hostSlot || this._vwId === null) {
      return false;
    }

    this._pool._sendToHost(this._hostSlot, {
      __mw: 'vwMsg',
      vwId: this._vwId,
      msg: message,
    });
    return true;
  }

  kill(signal?: NodeJS.Signals | number) {
    if (this.killed || this.exitCode !== null) {
      return true;
    }
    this.killed = true;
    const sig = typeof signal === 'string' ? signal : 'SIGTERM';
    if (!this._hostSlot || this._vwId === null) {
      this._finishExit(null, sig);
      return true;
    }
    this._pool._sendToHost(this._hostSlot, {
      __mw: 'vwKill',
      vwId: this._vwId,
      signal: sig,
    });
    const targetSlot = this._hostSlot;
    this._killTimer = setTimeout(() => {
      if (this.exitCode === null && targetSlot && !targetSlot.exited && targetSlot.child) {
        signalChild(targetSlot.child, 'SIGKILL');
      }
    }, VW_KILL_ESCALATE_MS);
    this._killTimer.unref?.();
    return true;
  }
}

// @provenance rule: rule_mw_sharded_coordinator_ownership
// @provenance rule: rule_mw_sharded_crash_containment
class WorkerHostPool {
  _hostCount = 1;
  _hosts = new Map<number, HostSlot>();
  _genByHost = new Map<number, number>();
  _vwSeq = 1;
  _sharedProxyUrl: string | null = null;
  _ownsSharedProxy = false;
  _virtualWorkersByPid: Map<number, Pick<ShardedVirtualWorkerHandle, 'kill'>> | null = null;
  _nextPidFn: (() => number) | null = null;
  _aggPackStats = { packed: 0, isolated: 0, reasons: new Map<string, number>() };
  _allTrackedV8Dirs = new Set<string>();
  _exitHookInstalled = false;

  attachVirtualRegistry(
    virtualWorkersByPid: Map<number, Pick<ShardedVirtualWorkerHandle, 'kill'>>,
    nextPidFn: () => number,
  ) {
    this._virtualWorkersByPid = virtualWorkersByPid;
    this._nextPidFn = nextPidFn;
  }

  _onHandleExited(pid: number) {
    if (this._virtualWorkersByPid) {
      this._virtualWorkersByPid.delete(pid);
    }
  }

  _nextVwId() {
    return this._vwSeq++;
  }

  getHostCount() {
    return this._hostCount;
  }

  isSharded() {
    return this._hostCount > 1;
  }

  _ensureExitSweepHook() {
    if (this._exitHookInstalled) {
      return;
    }
    this._exitHookInstalled = true;
    process.on('exit', () => {
      for (const dir of this._allTrackedV8Dirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          continue;
        }
      }
      this._allTrackedV8Dirs.clear();
      for (const slot of this._hosts.values()) {
        if (slot.child && !slot.exited) {
          signalChild(slot.child, 'SIGKILL');
        }
      }
    });
  }

  async prepare(actualWorkers = 1) {
    const requested = parseConfiguredNodeHosts(process.env);
    const maxUseful = Math.max(1, Number(actualWorkers) || 1);
    this._hostCount = Math.max(1, Math.min(requested, maxUseful));

    if (this._hostCount <= 1) {
      this._hostCount = 1;
      return;
    }

    this._ensureExitSweepHook();
    this._aggPackStats = { packed: 0, isolated: 0, reasons: new Map() };

    if (process.env.MILLWRIGHT_ASSET_CACHE === '1' || process.env.MILLWRIGHT_PACK_RENDERERS === '1') {
      this._sharedProxyUrl = await sharedAssetProxy.ensureStarted();
      this._ownsSharedProxy = true;
    }
  }

  spawnVirtualWorker(entryScript: string, options?: child_process.ForkOptions) {
    const pid = this._nextPidFn ? this._nextPidFn() : -(2000000 + this._vwSeq);
    const handle = new ShardedVirtualWorkerHandle(this, pid, entryScript, options);
    if (this._virtualWorkersByPid) {
      this._virtualWorkersByPid.set(pid, handle);
    }
    return handle;
  }

  _buildHostEnv(hostId: number, hostGen: number) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MILLWRIGHT_WORKER_HOST_ID: String(hostId),
      MILLWRIGHT_WORKER_HOST_GEN: String(hostGen),
      MILLWRIGHT_COORD_PID: String(process.pid),
      MILLWRIGHT_NODE_HOSTS: '1',
      MILLWRIGHT_SHARED_BROWSER_ROOTS: '1',
    };

    const explicitRaw = process.env.MILLWRIGHT_EXPLICIT_BROWSER_ROOTS;
    if (explicitRaw !== undefined && explicitRaw !== '') {
      const explicitRoots = Number(explicitRaw);
      if (Number.isInteger(explicitRoots) && explicitRoots >= 0) {
        env.MILLWRIGHT_SHARED_BROWSER_ROOTS =
          explicitRoots === 0 ? '0' : partitionSoftRendererLimit(explicitRoots, this._hostCount, hostId);
      }
    }

    if (this._sharedProxyUrl) {
      env.MILLWRIGHT_SHARED_PROXY_URL = this._sharedProxyUrl;
      const pin = sharedAssetProxy.launchPin();
      if (pin) {
        env.MILLWRIGHT_SHARED_PROXY_PIN = pin;
      }
    }

    const limitRaw = process.env.MILLWRIGHT_RENDERER_LIMIT;
    if (limitRaw !== undefined && limitRaw !== '') {
      const rawLimit = Number(limitRaw);
      if (Number.isInteger(rawLimit) && rawLimit >= 1) {
        env.MILLWRIGHT_RENDERER_LIMIT = partitionSoftRendererLimit(rawLimit, this._hostCount, hostId);
      }
    }

    return env;
  }

  _getOrSpawnHost(hostId: number): HostSlot {
    const existing = this._hosts.get(hostId);
    if (existing && !existing.exited && !existing.shuttingDown) {
      return existing;
    }

    const hostGen = (this._genByHost.get(hostId) || 0) + 1;
    this._genByHost.set(hostId, hostGen);

    const env = this._buildHostEnv(hostId, hostGen);
    const child = origFork(workerHostEntryPath, [], {
      env,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
    });

    const slot: HostSlot = {
      hostId,
      hostGen,
      child,
      ready: false,
      exited: false,
      shuttingDown: false,
      pendingQueue: [],
      activeWorkers: new Map(),
      syntheticHosts: new Set(),
      v8Dirs: new Set(),
      shutdownResolvers: [],
    };
    this._hosts.set(hostId, slot);

    child.on('message', (msg: HostEvent) => this._handleHostMessage(slot, msg));
    child.on('exit', (code, signal) => this._handleHostExit(slot, code, signal));
    child.on('error', () => {
      if (!slot.exited) {
        this._handleHostExit(slot, 1, null);
      }
    });

    return slot;
  }

  _sendToHost(slot: HostSlot, payload: HostCommand) {
    if (slot.exited) {
      return false;
    }
    if (!slot.ready) {
      slot.pendingQueue.push(payload);
      return true;
    }
    try {
      if (slot.child && slot.child.connected) {
        slot.child.send(payload);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private aggregate(stats: Extract<HostEvent, { __mw: 'shutdownAck' }>['stats']) {
    if (stats) {
      this._aggPackStats.packed += stats.packed || 0;
      this._aggPackStats.isolated += stats.isolated || 0;
      if (stats.reasons && typeof stats.reasons === 'object') {
        for (const [k, v] of Object.entries(stats.reasons)) {
          this._aggPackStats.reasons.set(k, (this._aggPackStats.reasons.get(k) || 0) + v);
        }
      }
    }
  }
  _handleHostMessage(slot: HostSlot, msg: HostEvent) {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.__mw === 'hostReady') {
      slot.ready = true;
      const queued = slot.pendingQueue.splice(0);
      for (const item of queued) {
        this._sendToHost(slot, item);
      }
      return;
    }

    if (msg.__mw === 'vwMsg') {
      const handle = slot.activeWorkers.get(msg.vwId);
      if (handle) {
        handle._deliverMessage(msg.msg);
      }
      return;
    }

    if (msg.__mw === 'vwExit') {
      const handle = slot.activeWorkers.get(msg.vwId);
      if (handle) {
        handle._finishExit(msg.code ?? 0, msg.signal);
      }
      return;
    }

    if (msg.__mw === 'ctrl') {
      this._handleHostControl(slot, msg);
      return;
    }

    if (msg.__mw === 'shutdownAck') {
      this.aggregate(msg.stats);
    }
  }

  _handleHostControl(slot: HostSlot, msg: HostControl) {
    if (msg.op === 'synReg') {
      try {
        sharedAssetProxy.registerSyntheticOrigin(msg.syntheticHost, msg.realHost);
        slot.syntheticHosts.add(msg.syntheticHost);
        if (msg.reqId !== undefined) {
          this._sendToHost(slot, { __mw: 'ctrlAck', reqId: msg.reqId, ok: true });
        }
      } catch (err) {
        if (msg.reqId !== undefined) {
          this._sendToHost(slot, {
            __mw: 'ctrlAck',
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    if (msg.op === 'synUnreg') {
      sharedAssetProxy.unregisterSyntheticOrigin(msg.syntheticHost);
      slot.syntheticHosts.delete(msg.syntheticHost);
      return;
    }

    if (msg.op === 'v8DirAdd' && msg.dir) {
      slot.v8Dirs.add(msg.dir);
      this._allTrackedV8Dirs.add(msg.dir);
      return;
    }

    if (msg.op === 'v8DirDel' && msg.dir) {
      slot.v8Dirs.delete(msg.dir);
      this._allTrackedV8Dirs.delete(msg.dir);
    }
  }

  _sweepV8Dir(dir: string, retryCount = 5) {
    if (!dir) {
      return true;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: retryCount, retryDelay: 50 });
    } catch {
      return !fs.existsSync(dir);
    }
    return true;
  }

  private cleanupDirs(slot: HostSlot) {
    const leftoverDirs: string[] = [];
    for (const dir of slot.v8Dirs) {
      if (!this._sweepV8Dir(dir, 5)) {
        leftoverDirs.push(dir);
      }
    }
    slot.v8Dirs.clear();
    if (leftoverDirs.length > 0) {
      const retryTimer = setTimeout(() => {
        for (const dir of leftoverDirs) {
          this._sweepV8Dir(dir, 8);
        }
      }, 200);
      retryTimer.unref?.();
    }
  }
  _handleHostExit(slot: HostSlot, code: number | null, signal: NodeJS.Signals | null) {
    if (slot.exited) {
      return;
    }
    slot.exited = true;

    if (this._hosts.get(slot.hostId) === slot) {
      this._hosts.delete(slot.hostId);
    }

    for (const synHost of slot.syntheticHosts) {
      sharedAssetProxy.unregisterSyntheticOrigin(synHost);
    }
    slot.syntheticHosts.clear();

    this.cleanupDirs(slot);

    const exitCode = signal ? null : (code ?? 1);
    const active = Array.from(slot.activeWorkers.values());
    slot.activeWorkers.clear();
    for (const handle of active) {
      handle._finishExit(exitCode, signal || null);
    }

    for (const resolve of slot.shutdownResolvers.splice(0)) {
      resolve();
    }
  }

  private reportPacking() {
    const total = this._aggPackStats.packed + this._aggPackStats.isolated;
    const routerDiag = this._ownsSharedProxy
      ? sharedAssetProxy.getRouterDiagnostics()
      : { passthroughOriginMismatches: {} };
    const mismatchEntries = Object.entries(routerDiag.passthroughOriginMismatches || {});
    if (
      process.env.MILLWRIGHT_PACK_RENDERERS === '1' &&
      total > 0 &&
      (this._aggPackStats.isolated > 0 || mismatchEntries.length > 0)
    ) {
      const reasonParts = Array.from(this._aggPackStats.reasons.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      const suffix = reasonParts ? ` (${reasonParts})` : '';
      console.error(
        `[millwright] pack-renderers: ${this._aggPackStats.packed}/${total} packed, ${this._aggPackStats.isolated}/${total} native-isolated${suffix}`,
      );
      if (mismatchEntries.length > 0) {
        const list = mismatchEntries.map(([orig, count]) => `${orig} (${count}x)`).join(', ');
        console.error(
          `[millwright] pack-renderers warning: passthrough origin(s) emitted real-origin Location headers: ${list}. Configure packRenderers.originMode: "rewrite" or add matching tests to packRenderers.isolateTests.`,
        );
      }
    }
  }
  async shutdownAll() {
    const slots = Array.from(this._hosts.values());
    if (slots.length > 0) {
      await Promise.all(
        slots.map(
          (slot) =>
            new Promise<void>((resolve) => {
              if (slot.exited) {
                resolve();
                return;
              }
              slot.shuttingDown = true;
              const done = () => {
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(() => {
                if (!slot.exited && slot.child) {
                  signalChild(slot.child, 'SIGKILL');
                }
                resolve();
              }, HOST_SHUTDOWN_TIMEOUT_MS);
              timer.unref?.();

              slot.shutdownResolvers.push(done);
              slot.child.once('exit', done);
              if (!this._sendToHost(slot, { __mw: 'shutdown' })) {
                signalChild(slot.child, 'SIGTERM');
              }
            }),
        ),
      );
    }

    if (this._allTrackedV8Dirs.size > 0) {
      for (const dir of Array.from(this._allTrackedV8Dirs)) {
        if (this._sweepV8Dir(dir, 10)) {
          this._allTrackedV8Dirs.delete(dir);
        }
      }
    }

    this.reportPacking();
    if (this._ownsSharedProxy) {
      this._ownsSharedProxy = false;
      this._sharedProxyUrl = null;
      await sharedAssetProxy.close().catch(() => {});
    }
  }
}

const workerHostPool = new WorkerHostPool();

export { WorkerHostPool, workerHostPool, parseConfiguredNodeHosts, partitionSoftRendererLimit };

function signalChild(child: child_process.ChildProcess, signal: NodeJS.Signals) {
  try {
    child.kill(signal);
  } catch {
    return;
  }
}
