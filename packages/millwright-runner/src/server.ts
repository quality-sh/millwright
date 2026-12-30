import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Plan } from './plan.ts';
import type { PlaywrightTestConfig } from '@playwright/test';
export type Server = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, unknown[]>;
const groups = new Set<number>();
let stopped = false;
export function stopServers() {
  stopped = true;
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) {
        console.error(e);
      }
    }
  }
  groups.clear();
}
async function ready({ url, port }: Server, timeout: number) {
  if (port) {
    return new Promise<boolean>((done) => {
      const socket = connect(port, 'localhost');
      function finish(ok: boolean) {
        socket.destroy();
        done(ok);
      }
      socket
        .setTimeout(timeout)
        .once('timeout', () => finish(false))
        .once('error', () => finish(false))
        .once('connect', () => finish(true));
    });
  }
  if (!url) {
    throw Error('config.webServer requires a port or url');
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: '*/*' } });
    await response.body?.cancel();
    return response.status < 404;
  } catch {
    return false;
  }
}
async function start(server: Server, root: string) {
  const { timeout = 60000, port, url, name = 'WebServer' } = server;
  const end = Date.now() + timeout;
  if (await ready(server, Math.min(1000, timeout))) {
    if (server.reuseExistingServer) {
      return;
    }
    throw Error(
      `${url ?? `http://localhost:${port}`} is already used, make sure that nothing is running on the port/url`,
    );
  }
  if (stopped) {
    return;
  }
  const exit = launch(server, root, name);
  while (!stopped && Date.now() < end) {
    if (await Promise.race([exit, ready(server, Math.max(1, Math.min(1000, end - Date.now())))])) {
      return;
    }
    await Promise.race([exit, delay(50)]);
  }
  throw Error(`Timed out waiting ${timeout}ms from config.webServer.`);
}
function launch(server: Server, root: string, name: string) {
  const { command } = server;
  const child = spawn(command, {
    shell: true,
    detached: true,
    cwd: resolve(root, server.cwd ?? '.'),
    env: { ...process.env, PLAYWRIGHT_TEST: '1', BROWSER: 'none', ...server.env },
  });
  if (child.pid) {
    groups.add(child.pid);
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk) => {
      if ((server[stream] ?? (stream === 'stderr' ? 'pipe' : 'ignore')) === 'pipe') {
        process.stderr.write(`[${name}] ${chunk}`);
      }
    });
  }
  return new Promise<never>((_, reject) =>
    child
      .once('error', reject)
      .once('exit', (code) =>
        reject(Error(`Process from config.webServer was not able to start. Exit code: ${code}`)),
      ),
  );
}
export async function startServers(plan: Plan) {
  for (const server of [plan.webServer ?? []].flat()) {
    await start(server, plan.configDir);
  }
}
