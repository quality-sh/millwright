import { appendFileSync, closeSync, constants, fstatSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { BrowserServer } from 'playwright-core';
import { checkPath } from './dsl.ts';

type Stop = 'last-client' | 'shutdown' | 'proxy-exit' | 'startup-error';
const failure = /unsupported CBOR token [0-9a-f]{1,2}|unsupported CBOR head|invalid CRDTP (?:string|envelope)|oversized CDP frame|truncated CDP item|invalid envelope payload|trailing envelope data|trailing bytes|expected CBOR byte string|recursion limit exceeded|lone leading surrogate|unexpected end of hex escape|broken pipe|connection reset by peer|failed to fill whole buffer/i;

function diagnostic(line: string) {
  const signal = /^Received signal (\d+)/.exec(line);
  if (signal) return { event: 'chrome-signal', signal: Number(signal[1]) };
  if (line.startsWith('mw-cdp-shim: relay exited:')) {
    return { event: 'relay-error', kind: failure.exec(line)?.[0] ?? 'other' };
  }
  const site = /^\[[\d:/.+-]+:FATAL:(?:[a-zA-Z0-9_.-]+\/)*([a-zA-Z0-9_-]{1,96}\.(?:cc|cpp|c|h|rs))[:(](\d{1,7})\)?\]/.exec(line);
  if (site) return { event: 'fatal', source: site[1], line: Number(site[2]) };
  if (/FATAL:|Check failed:/.test(line)) return { event: 'fatal' };
  if (line.includes('panicked at')) return { event: 'panic' };
}

function append(path: string, record: object) {
  checkPath(path);
  const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags, 0o600);
  try {
    if (fstatSync(fd).isFile()) appendFileSync(fd, JSON.stringify(record) + '\n');
  } finally {
    closeSync(fd);
  }
}

export function browserLifetime(server: BrowserServer, path = process.env.MW_BROWSER_EVENTS) {
  const child = server.process();
  let reason: Stop | 'unexpected' = 'unexpected';
  let stopping: Promise<void> | undefined;
  const emit = (data: object) => {
    if (!path) return;
    const record = { at: Date.now(), pid: child.pid, ...data };
    try {
      append(path, record);
    } catch {
      console.error('Cannot record browser lifecycle event');
    }
  };
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const exit = () => emit({ event: 'exit', code: child.exitCode, signal: child.signalCode, reason });
  if (exited()) exit();
  else if (path) {
    emit({ event: 'ready' });
    child.once('exit', exit);
  }
  if (path && child.stderr && !exited()) {
    const lines = createInterface({ input: child.stderr });
    child.once('close', () => lines.close());
    lines.on('line', line => {
      const record = diagnostic(line);
      if (record) emit(record);
    });
  }
  return (stop: Stop) => {
    if (stopping) return stopping;
    if (exited()) return Promise.resolve();
    reason = stop;
    emit({ event: 'stop', reason });
    return (stopping = server.kill());
  };
}
