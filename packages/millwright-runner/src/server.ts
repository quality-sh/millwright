import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { connect } from 'node:net';
import { get as http } from 'node:http';
import { get as https } from 'node:https';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Plan } from './plan.ts';
import type { PlaywrightTestConfig } from '@playwright/test';
export type Server = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, unknown[]>;
const debug = process.env.DEBUG?.includes('pw:webserver');
const shutdowns: (() => Promise<void>)[] = [];
let stopping = false;
export async function stopServices() {
  stopping = true;
  const results = await Promise.allSettled(shutdowns.splice(0).reverse().map(stop => stop()));
  for (const result of results) if (result.status === 'rejected') console.error(result.reason);
}
function available({ port, url, ignoreHTTPSErrors }: Server, timeout: number) {
  return new Promise<boolean>(done => {
    if (port) {
      const socket = connect(port, 'localhost');
      const end = (ok: boolean) => { socket.destroy(); done(ok); };
      socket.setTimeout(timeout).once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false));
    } else if (url) {
      const target = new URL(url);
      if (debug) console.error('HTTP GET: ' + target.href);
      const get = target.protocol === 'https:' ? https : http;
      get(target, { signal: AbortSignal.timeout(timeout), rejectUnauthorized: !ignoreHTTPSErrors, headers: { Accept: '*/*' } }, res => {
        res.destroy();
        done((res.statusCode ?? 500) < 404);
      }).on('error', () => done(false));
    } else done(false);
  });
}
function supervise(child: ChildProcessWithoutNullStreams, graceful: Server['gracefulShutdown']) {
  const { pid } = child, closed = Promise.withResolvers<void>(), failure = Promise.withResolvers<never>();
  let exited = false;
  child.once('error', failure.reject).once('close', () => closed.resolve()).once('exit', (code, signal) => {
    exited = true;
    failure.reject(Error(`Process from config.webServer was not able to start. Exit code: ${code ?? signal}`));
  });
  const wait = (ms: number) => Promise.race([closed.promise, delay(ms, undefined, { ref: false })]);
  if (pid) shutdowns.push(async () => {
    try {
      if (!exited && graceful) {
        process.kill(-pid, graceful.signal);
        await wait(graceful.timeout);
      }
      if (!exited) process.kill(-pid, 'SIGKILL');
      await wait(500);
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) throw e;
    } finally {
      child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
    }
  });
  return failure;
}
function prefixLines(name: string) {
  let atStart = true;
  return (chunk: string) => {
    let out = '';
    for (const part of chunk.split(/(\r?\n)/)) {
      if (!part) continue;
      const newline = part === '\n' || part === '\r\n';
      out += newline ? part : `${atStart ? `[${name}] ` : ''}${part}`;
      atStart = newline;
    }
    if (out) process.stderr.write(out);
  };
}
function output(child: ChildProcessWithoutNullStreams, server: Server, vars: NodeJS.ProcessEnv) {
  const ready = Promise.withResolvers<void>(), detach: (() => void)[] = [];
  for (const stream of ['stdout', 'stderr'] as const) {
    const pipe = child[stream].setEncoding('utf8'), pattern = server.wait?.[stream];
    if (debug || (server[stream] ?? (stream === 'stderr' ? 'pipe' : 'ignore')) === 'pipe')
      pipe.on('data', prefixLines(server.name ?? 'WebServer'));
    if (!pattern) { pipe.resume(); continue; }
    let text = '';
    const scan = (chunk: string) => {
      text = (text + chunk).slice(-65536);
      pattern.lastIndex = 0;
      const match = pattern.exec(stripVTControlCharacters(text));
      if (!match) return;
      for (const [key, value] of Object.entries(match.groups ?? {})) vars[key.toUpperCase()] = value;
      detach.forEach(remove => remove());
      ready.resolve();
    };
    pipe.on('data', scan);
    detach.push(() => pipe.off('data', scan));
  }
  return server.wait ? ready.promise : undefined;
}
function validate(server: Server) {
  if (server.command?.trim() === '') throw Error('config.webServer.command cannot be empty');
  if (server.port && server.url) throw Error("Exactly one of 'port' or 'url' is required in config.webServer.");
  if (!server.port && !server.url && !server.wait?.stdout && !server.wait?.stderr) throw Error('config.webServer requires a port or url or wait');
}
export async function service(server: Server, plan: Plan, vars: NodeJS.ProcessEnv) {
  validate(server);
  const { port, url, timeout = 60000, command } = server, end = Date.now() + timeout;
  const probe = () => available(server, Math.max(1, Math.min(1000, end - Date.now())));
  const used = await probe();
  if (stopping) return;
  if (used) {
    if (server.reuseExistingServer) return;
    throw Error(`${url ?? `http://localhost:${port}`} is already used, make sure that nothing is running on the port/url`);
  }
  if (!command) throw Error('config.webServer.command is required to start a server');
  const shellCommand = server.gracefulShutdown ? "trap ':' TERM INT; " + command : command;
  const child = spawn(shellCommand, {
    shell: true, detached: true, cwd: resolve(plan.configDir, server.cwd ?? '.'),
    env: { ...process.env, ...vars, PLAYWRIGHT_TEST: '1', BROWSER: 'none', ...server.env }
  });
  if (debug) console.error('Process started', child.pid);
  return waitForService(child, server, vars, end, probe);
}
async function waitForService(child: ChildProcessWithoutNullStreams, server: Server, vars: NodeJS.ProcessEnv, end: number, probe: () => Promise<boolean>) {
  const { timeout = 60000, port, url } = server;
  const failure = supervise(child, server.gracefulShutdown);
  const timer = setTimeout(() => failure.reject(Error(`Timed out waiting ${timeout}ms from config.webServer.`)), end - Date.now());
  try {
    const ready = output(child, server, vars);
    if (ready) await Promise.race([ready, failure.promise]);
    while (!stopping && (port || url)) {
      if (await Promise.race([probe(), failure.promise])) break;
      await Promise.race([delay(100), failure.promise]);
    }
    if (debug) console.error('WebServer available');
  } finally { clearTimeout(timer); }
}
