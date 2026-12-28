import type { SchedulerCommand, SchedulerReplies } from './types/contracts.js';
// Live bridge between Playwright's Dispatcher and Millwright's verified Rust
// `millwright-sched` coprocess (AIMD 3-gate admission controller + 12-invariant shadow monitor).

import { spawn } from 'node:child_process';
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import readline = require('node:readline');

function detectLinuxMusl() {
  if (process.platform !== 'linux')
    return false;
  try {
    const report: { header?: { glibcVersionRuntime?: string } } = process.report?.getReport?.();
    if (report?.header && !report.header.glibcVersionRuntime)
      return true;
  } catch {}
  return false;
}

function platformPackageName() {
  const { platform, arch } = process;
  if (platform === 'linux' && arch === 'x64')
    return detectLinuxMusl() ? '@millwright/sched-linux-x64-musl' : '@millwright/sched-linux-x64';
  if (platform === 'linux' && arch === 'arm64')
    return detectLinuxMusl() ? '@millwright/sched-linux-arm64-musl' : '@millwright/sched-linux-arm64';
  if (platform === 'darwin' && arch === 'arm64')
    return '@millwright/sched-darwin-arm64';
  if (platform === 'darwin' && arch === 'x64')
    return '@millwright/sched-darwin-x64';
  if (platform === 'win32' && arch === 'x64')
    return '@millwright/sched-win32-x64';
  return null;
}

function resolveOptionalDepBinary() {
  const pkgName = platformPackageName();
  if (!pkgName)
    return null;
  const binName = process.platform === 'win32' ? 'millwright-sched.exe' : 'millwright-sched';
  try {
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
    const candidate = path.join(path.dirname(pkgJsonPath), 'bin', binName);
    if (fs.existsSync(candidate))
      return candidate;
  } catch {
    // Optional dependency not installed for this platform
  }
  return null;
}

function resolveSchedBinary() {
  const repoRoot = path.resolve(__dirname, '../../..');
  const binName = process.platform === 'win32' ? 'millwright-sched.exe' : 'millwright-sched';
  const candidates = [
    process.env.MILLWRIGHT_SCHED_BIN,
    resolveOptionalDepBinary(),
    path.join(__dirname, '../bin', binName),
    path.join(repoRoot, 'target/release', binName),
    process.env.CARGO_TARGET_DIR ? path.join(process.env.CARGO_TARGET_DIR, 'release', binName) : null,
    path.join(os.homedir(), '.cache/cargo-target/release', binName),
  ].filter(c => c != null);
  for (const c of candidates) {
    if (fs.existsSync(c))
      return c;
  }
  return null;
}

function detectAllowedCpuCount() {
  if (process.platform === 'linux') {
    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const m = status.match(/^Cpus_allowed_list:\s*(.+)$/m);
      if (m) {
        let count = 0;
        for (const part of m[1].trim().split(',')) {
          const p = part.trim();
          if (!p) continue;
          const dash = p.indexOf('-');
          if (dash > 0) {
            const a = Number(p.slice(0, dash));
            const b = Number(p.slice(dash + 1));
            if (Number.isInteger(a) && Number.isInteger(b) && b >= a)
              count += (b - a + 1);
          } else if (/^\d+$/.test(p)) {
            count += 1;
          }
        }
        if (count > 0)
          return count;
      }
    } catch {}
  }
  return Math.max(1, os.cpus().length);
}

type BridgeCommand = Exclude<SchedulerCommand, { cmd: 'admit' }>;
type SchedulerProcess = import('node:child_process').ChildProcessByStdio<
  import('node:stream').Writable, import('node:stream').Readable, null>;

class SchedulerBridge {
  readonly _enabled = process.env.MILLWRIGHT_ADAPTIVE === '1' ||
    process.env.MILLWRIGHT_SCHED_VERIFY === '1' || !!process.env.MILLWRIGHT_SCHED_TRACE;
  readonly _adaptive = process.env.MILLWRIGHT_ADAPTIVE === '1';
  _targetWorkers = Infinity;
  _maxWorkers = Infinity;
  _jobSeq = 0;
  _resolveClose?: (ok: boolean) => void;
  _deadline?: NodeJS.Timeout;
  _closing?: Promise<boolean>;
  _finish?: (ok: boolean, reason?: unknown) => void;
  _proc: SchedulerProcess | null = null;
  _sampleTimer?: NodeJS.Timeout;
  _onTargetIncreased: (() => void) | null = null;
  _pending: BridgeCommand['cmd'][] = [];
  _violations: string[] = [];

  constructor(readonly _launch?: () => SchedulerProcess) {}

  isEnabled() {
    return this._enabled;
  }

  targetWorkers() {
    return this._targetWorkers;
  }

  shouldThrottle(activeSlots: number) {
    if (!this._adaptive || !this._proc)
      return false;
    return activeSlots >= this._targetWorkers;
  }

  init(maxWorkers: number, onTargetIncreased?: () => void) {
    if (!this._enabled)
      return;
    this._maxWorkers = Number.isSafeInteger(maxWorkers) && maxWorkers > 0 ? maxWorkers : 1;
    this._targetWorkers = this._adaptive
      ? Math.min(this._maxWorkers, detectAllowedCpuCount() * 2)
      : this._maxWorkers;
    this._onTargetIncreased = onTargetIncreased || null;

    if (!this._proc) {
      const bin = this._launch ? '' : resolveSchedBinary();
      if (bin === null) {
        if (process.env.MILLWRIGHT_SCHED_VERIFY === '1') {
          throw new Error('[millwright] millwright-sched binary not found; run `cargo build --release --bin millwright-sched`');
        }
        return;
      }
      this._closing = undefined;
      const proc = this._proc = this._launch ? this._launch() : spawn(bin, [], {
        stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env },
      });
      proc.unref?.();
      const rl = readline.createInterface({ input: proc.stdout });
      const exit = () => proc.kill();
      process.once('exit', exit);
      const finish = (ok: boolean, reason?: unknown) => {
        if (proc !== this._proc) return;
        this._proc = null;
        this._onTargetIncreased = null;
        this._pending.length = 0;
        clearInterval(this._sampleTimer);
        clearTimeout(this._deadline);
        process.off('exit', exit);
        rl.close();
        if (!ok) {
          console.error('[millwright-sched] transport failure:', reason);
          if (process.env.MILLWRIGHT_SCHED_VERIFY === '1') process.exitCode = 1;
          proc.kill();
        }
        this._resolveClose?.(ok);
        this._resolveClose = undefined;
        this._closing = Promise.resolve(ok);
        this._finish = undefined;
      };
      this._finish = finish;
      const fail = (err: unknown) => finish(false, err);
      proc.on('error', fail);
      proc.stdin.on('error', fail);
      rl.on('error', fail);
      proc.once('exit', code => {
        // A normal exit can precede delivery of buffered stdout.
        if (!this._closing || code !== 0) fail(`unexpected exit ${code}`);
      });
      rl.once('close', () => fail('unexpected EOF'));
      rl.on('line', line => {
        if (this._proc !== proc) return;
        const cmd = this._pending.shift();
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          return fail('invalid JSON');
        }
        if (!isRecord(msg)) return fail(`invalid ${cmd} reply`);
        if (msg.ok === false && typeof msg.error === 'string') return fail(msg.error);
        if (cmd === 'dispatch' && msg.ok === false && typeof msg.violation === 'string' && msg.violation && Object.keys(msg).length === 2) {
          this._violations.push(msg.violation);
          console.error(`[millwright-sched] INVARIANT VIOLATION: ${msg.violation}`);
          process.exitCode = 1;
          return;
        }
        if (!cmd || !validReply(cmd, msg, this._maxWorkers)) return fail(`invalid ${cmd} reply`);
        if (cmd === 'quit') return finish(true);
        if (cmd === 'stats' && process.env.MILLWRIGHT_SCHED_STATS === '1')
          console.error(`[millwright-sched] stats: ${line}`);
        if (typeof msg.target_workers === 'number') {
          const prev = this._targetWorkers;
          this._targetWorkers = msg.target_workers;
          if (this._adaptive && !this._closing) {
            try {
              for (let i = prev; i < msg.target_workers; ++i) this._onTargetIncreased?.();
            } catch (err) {
              console.error('[millwright-sched] admission callback failed:', err);
            }
          }
        }
      });
    }

    this._send({ cmd: 'init', workers: this._maxWorkers });
    if (this._adaptive && this._proc) {
      clearInterval(this._sampleTimer);
      this._sampleTimer = setInterval(() => this._send({ cmd: 'sample' }), 250);
      this._sampleTimer.unref();
    }
  }

  onDispatch(slot: number, workerIndex?: number) {
    if (!this._proc)
      return;
    const job = `j${++this._jobSeq}`;
    const payload: SchedulerCommand = { cmd: 'dispatch', slot, job };
    if (typeof workerIndex === 'number')
      payload.worker_index = workerIndex;
    this._send(payload);
  }

  onComplete(slot: number, durationMs: number) {
    if (!this._proc)
      return;
    this._send({
      cmd: 'complete',
      slot,
      duration_ms: Math.max(0.1, Number(durationMs) || 1),
    });
  }

  shutdown() {
    clearInterval(this._sampleTimer);
    if (this._closing) return this._closing;
    if (!this._proc) return Promise.resolve(true);
    const closing = new Promise<boolean>(resolve => { this._resolveClose = resolve; });
    this._closing = closing;
    this._deadline = setTimeout(() => this._finish?.(false, 'shutdown timeout'), 2000);
    this._send({ cmd: 'stats' });
    this._send({ cmd: 'quit' });
    try { this._proc?.stdin.end(); } catch (err) { this._finish?.(false, err); }
    return closing;
  }

  _send(obj: BridgeCommand) {
    if (!this._proc) return;
    if (this._proc.killed || !this._proc.stdin.writable)
      return this._finish?.(false, 'pipe closed');
    this._pending.push(obj.cmd);
    try {
      this._proc.stdin.write(JSON.stringify(obj) + '\n');
    } catch (err) {
      this._finish?.(false, err);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const statsFields = ['dispatches', 'completions', 'active', 'violations', 'shed_events', 'increase_events'];
// @provenance rule: rule_mw_scheduler_protocol
function validReply<C extends BridgeCommand['cmd']>(cmd: C, msg: Record<string, unknown>, max: number):
    msg is Record<string, unknown> & SchedulerReplies[C] {
  if (msg?.ok !== true) return false;
  const size = Object.keys(msg).length;
  if (cmd === 'complete' || cmd === 'quit' || cmd === 'stop') return size === 1;
  if (typeof msg.target_workers !== 'number' || !Number.isSafeInteger(msg.target_workers) || msg.target_workers < 1 || msg.target_workers > max) return false;
  if (cmd === 'stats') return size === 8 && statsFields.every(k => typeof msg[k] === 'number' && Number.isSafeInteger(msg[k]) && msg[k] >= 0);
  if (cmd === 'sample') return size === 5 && [msg.mem_ratio, msg.cpu_ratio, msg.latency_ratio].every(Number.isFinite);
  if (cmd === 'init') return size === 3 && Number.isFinite(msg.mem_ratio);
  return cmd === 'dispatch' && size === 2;
}

const schedulerBridge = new SchedulerBridge();

export {
  SchedulerBridge,
  schedulerBridge,
  resolveSchedBinary,
  platformPackageName,
  resolveOptionalDepBinary,
};
