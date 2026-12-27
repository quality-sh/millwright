'use strict';

// Live bridge between Playwright's Dispatcher and Millwright's verified Rust
// `millwright-sched` coprocess (AIMD 3-gate admission controller + 12-invariant shadow monitor).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

function detectLinuxMusl() {
  if (process.platform !== 'linux')
    return false;
  try {
    /** @type {{header?: {glibcVersionRuntime?: string}}} */
    const report = process.report?.getReport?.();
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

class SchedulerBridge {
  constructor() {
    this._enabled =
      process.env.MILLWRIGHT_ADAPTIVE === '1' ||
      process.env.MILLWRIGHT_SCHED_VERIFY === '1' ||
      !!process.env.MILLWRIGHT_SCHED_TRACE;
    this._adaptive = process.env.MILLWRIGHT_ADAPTIVE === '1';
    this._proc = null;
    this._targetWorkers = Infinity;
    this._maxWorkers = Infinity;
    /** @type {string[]} */
    this._violations = [];
    this._onTargetIncreased = null;
    this._jobSeq = 0;
  }

  isEnabled() {
    return this._enabled;
  }

  targetWorkers() {
    return this._targetWorkers;
  }

  /** @param {number} activeSlots */
  shouldThrottle(activeSlots) {
    if (!this._adaptive || !this._proc)
      return false;
    return activeSlots >= this._targetWorkers;
  }

  /**
   * @param {number} maxWorkers
   * @param {() => void} onTargetIncreased
   */
  init(maxWorkers, onTargetIncreased) {
    if (!this._enabled)
      return;
    this._maxWorkers = Math.max(1, Number(maxWorkers) || 1);
    this._targetWorkers = this._adaptive
      ? Math.min(this._maxWorkers, detectAllowedCpuCount() * 2)
      : this._maxWorkers;
    this._onTargetIncreased = onTargetIncreased || null;

    if (!this._proc) {
      const bin = resolveSchedBinary();
      if (!bin) {
        if (process.env.MILLWRIGHT_SCHED_VERIFY === '1') {
          throw new Error('[millwright] millwright-sched binary not found; run `cargo build --release --bin millwright-sched`');
        }
        return;
      }
      this._proc = spawn(bin, [], {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env },
      });
      this._proc.unref?.();
      const proc = this._proc;
      const rl = readline.createInterface({ input: this._proc.stdout });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.ok === false && msg.violation) {
            this._violations.push(msg.violation);
            console.error(`[millwright-sched] INVARIANT VIOLATION: ${msg.violation}`);
            process.exitCode = 1;
          }
          if (proc === this._proc && typeof msg.target_workers === 'number') {
            const prev = this._targetWorkers;
            this._targetWorkers = msg.target_workers;
            if (this._adaptive && this._targetWorkers > prev && this._onTargetIncreased) {
              const delta = this._targetWorkers - prev;
              for (let i = 0; i < delta; i++) {
                this._onTargetIncreased();
              }
            }
          }
          if (msg.dispatches !== undefined && process.env.MILLWRIGHT_SCHED_STATS === '1') {
            console.error(`[millwright-sched] stats: ${line}`);
          }
        } catch {
          // Ignore malformed output
        }
      });
      process.once('beforeExit', () => this.shutdown());
      process.once('exit', () => {
        try { this._proc?.kill(); } catch {}
      });
    }

    this._send({ cmd: 'init', workers: this._maxWorkers });
    if (this._adaptive) {
      clearInterval(this._sampleTimer);
      this._sampleTimer = setInterval(() => this._send({ cmd: 'sample' }), 250);
      this._sampleTimer.unref();
    }
  }

  /**
   * @param {number} slot
   * @param {number | undefined} workerIndex
   */
  onDispatch(slot, workerIndex) {
    if (!this._proc)
      return;
    const job = `j${++this._jobSeq}`;
    /** @type {{cmd: string, slot: number, job: string, worker_index?: number}} */
    const payload = { cmd: 'dispatch', slot, job };
    if (typeof workerIndex === 'number')
      payload.worker_index = workerIndex;
    this._send(payload);
  }

  /**
   * @param {number} slot
   * @param {number} durationMs
   */
  onComplete(slot, durationMs) {
    if (!this._proc)
      return;
    this._send({
      cmd: 'complete',
      slot,
      duration_ms: Math.max(0.1, Number(durationMs) || 1),
    });
  }

  onStop() {
    clearInterval(this._sampleTimer);
    if (!this._proc)
      return;
    this._send({ cmd: 'stop' });
  }

  shutdown() {
    clearInterval(this._sampleTimer);
    if (!this._proc)
      return;
    this._send({ cmd: 'stats' });
    this._send({ cmd: 'quit' });
    try { this._proc.stdin.end(); } catch {}
    this._proc = null;
  }

  /** @param {Record<string, string | number>} obj */
  _send(obj) {
    if (!this._proc || this._proc.killed || !this._proc.stdin.writable)
      return;
    try {
      this._proc.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      // Pipe closed on exit
    }
  }
}

const schedulerBridge = new SchedulerBridge();

module.exports = {
  schedulerBridge,
  resolveSchedBinary,
  platformPackageName,
  resolveOptionalDepBinary,
};
