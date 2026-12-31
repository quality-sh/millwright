import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { BrowserServer } from 'playwright-core';

type Stop = 'last-client' | 'shutdown' | 'proxy-exit' | 'startup-error';
const failure = /unsupported CBOR token [0-9a-f]{1,2}|unsupported CBOR head|invalid CRDTP (?:string|envelope)|oversized CDP frame|truncated CDP item|invalid envelope payload|trailing envelope data|trailing bytes|expected CBOR byte string|recursion limit exceeded|lone leading surrogate|unexpected end of hex escape|broken pipe|connection reset by peer|failed to fill whole buffer/i;

function diagnostic(line: string) {
  const signal = /^Received signal (\d+)/.exec(line);
  if (signal) return { event: 'chrome-signal', signal: Number(signal[1]) };
  if (line.startsWith('mw-cdp-shim: relay exited:')) {
    return { event: 'relay-error', kind: failure.exec(line)?.[0] ?? 'other' };
  }
  if (/FATAL:|Check failed:/.test(line)) return { event: 'fatal' };
  if (line.includes('panicked at')) return { event: 'panic' };
}

export function browserLifetime(server: BrowserServer) {
  const path = process.env.MW_BROWSER_EVENTS;
  if (!path) return (_reason: Stop) => server.kill();
  const child = server.process();
  let reason: Stop | 'unexpected' = 'unexpected';
  const emit = (data: object) => {
    const record = { at: Date.now(), pid: child.pid, ...data };
    try {
      appendFileSync(path, JSON.stringify(record) + '\n');
    } catch {
      console.error('Cannot record browser lifecycle event');
    }
  };
  emit({ event: 'ready' });
  if (child.stderr) {
    createInterface({ input: child.stderr }).on('line', line => {
      const record = diagnostic(line);
      if (record) emit(record);
    });
  }
  child.once('exit', (code, signal) => emit({ event: 'exit', code, signal, reason }));
  return (stop: Stop) => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    if (reason === 'unexpected') reason = stop;
    emit({ event: 'stop', reason });
    return server.kill();
  };
}
