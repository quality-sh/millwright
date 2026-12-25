'use strict';

// Live bridge between Playwright's Dispatcher and Bloodwright's verified Rust
// `bloodwright-sched` coprocess (AIMD 3-gate admission controller + 12-invariant shadow monitor).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

function resolveSchedBinary() {
  const repoRoot = path.resolve(__dirname, '../../..');
  const candidates = [
    process.env.BLOODWRIGHT_SCHED_BIN,
    path.join(__dirname, '../bin/bloodwright-sched'),
    path.join(repoRoot, 'target/release/bloodwright-sched'),
    process.env.CARGO_TARGET_DIR ? path.join(process.env.CARGO_TARGET_DIR, 'release/bloodwright-sched') : null,
    path.join(os.homedir(), '.cache/cargo-target/release/bloodwright-sched'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c))
      return c;
  }
  return null;
}

class SchedulerBridge {
  constructor() {
    this._enabled =
      process.env.BLOODWRIGHT_ADAPTIVE === '1' ||
      process.env.BLOODWRIGHT_SCHED_VERIFY === '1' ||
      !!process.env.BLOODWRIGHT_SCHED_TRACE;
    this._adaptive = process.env.BLOODWRIGHT_ADAPTIVE === '1';
    this._proc = null;
    this._targetWorkers = Infinity;
    this._maxWorkers = Infinity;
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

  shouldThrottle(activeSlots) {
    if (!this._adaptive || !this._proc)
      return false;
    return activeSlots >= this._targetWorkers;
  }

  init(maxWorkers, onTargetIncreased) {
    if (!this._enabled)
      return;
    this._maxWorkers = Math.max(1, Number(maxWorkers) || 1);
    this._targetWorkers = this._maxWorkers;
    this._onTargetIncreased = onTargetIncreased || null;

    if (!this._proc) {
      const bin = resolveSchedBinary();
      if (!bin) {
        if (process.env.BLOODWRIGHT_SCHED_VERIFY === '1') {
          throw new Error('[bloodwright] bloodwright-sched binary not found; run `cargo build --release --bin bloodwright-sched`');
        }
        return;
      }
      this._proc = spawn(bin, [], {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env },
      });
      this._proc.unref?.();
      const rl = readline.createInterface({ input: this._proc.stdout });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.ok === false && msg.violation) {
            this._violations.push(msg.violation);
            console.error(`[bloodwright-sched] INVARIANT VIOLATION: ${msg.violation}`);
            process.exitCode = 1;
          }
          if (typeof msg.target_workers === 'number') {
            const prev = this._targetWorkers;
            this._targetWorkers = msg.target_workers;
            if (this._adaptive && this._targetWorkers > prev && this._onTargetIncreased) {
              this._onTargetIncreased();
            }
          }
          if (msg.dispatches !== undefined && process.env.BLOODWRIGHT_SCHED_STATS === '1') {
            console.error(`[bloodwright-sched] stats: ${line}`);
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
  }

  onDispatch(slot, workerIndex) {
    if (!this._proc)
      return;
    const job = `j${++this._jobSeq}`;
    const payload = { cmd: 'dispatch', slot, job };
    if (typeof workerIndex === 'number')
      payload.worker_index = workerIndex;
    this._send(payload);
  }

  onComplete(slot, durationMs) {
    if (!this._proc)
      return;
    this._send({
      cmd: 'complete',
      slot,
      duration_ms: Math.max(0.1, Number(durationMs) || 1),
      cpu_ratio: 0,
    });
  }

  onStop() {
    if (!this._proc)
      return;
    this._send({ cmd: 'stop' });
  }

  shutdown() {
    if (!this._proc)
      return;
    this._send({ cmd: 'stats' });
    this._send({ cmd: 'quit' });
    try { this._proc.stdin.end(); } catch {}
    this._proc = null;
  }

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
};
