import { existsSync } from 'node:fs';
import { flags } from './flags.ts';
import { contextDefaults } from './defaults.ts';
import { chromium, type LaunchOptions } from 'playwright-core';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import { checkOptions } from './isolation.ts';
import { browserLifetime } from './browser-events.ts';
const env = process.env;
export const packed = flags.includes('--pack-renderers') || env.MW_PACK_RENDERERS === '1';
export function numeric(name: string, fallback: number) {
  const i = flags.indexOf(name);
  const n = Number(
    i >= 0 ? flags[i + 1] : (flags.find((a) => a.startsWith(name + '='))?.split('=')[1] ?? fallback),
  );
  if (!Number.isInteger(n) || n < 1 || n > 64) {
    throw Error(`Invalid ${name}`);
  }
  return n;
}
export const limit = numeric('--renderer-limit', 8);
type Options = LaunchOptions & { wsPath?: string; port?: number };
export type Launch = { options: Options; key?: string; port: MessagePort };
// @provenance rule: rule_mw_runner_public
async function gateway(options: Options, forget: () => void) {
  const server = await chromium.launchServer({
    ...options,
    host: '127.0.0.1',
    port: 0,
    wsPath: undefined,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  const stop = browserLifetime(server);
  const upstream = new URL(server.wsEndpoint());
  const front = createServer((_, res) => res.writeHead(404).end());
  const path = '/' + (options.wsPath ?? upstream.pathname).replace(/^\/+/, '');
  let endpoint = '';
  front.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    const url = req.url ?? '';
    const query = url.slice(url.indexOf('?') < 0 ? url.length : url.indexOf('?'));
    if (
      url !== path + query ||
      (origin !== undefined && origin !== new URL(endpoint.replace('ws:', 'http:')).origin)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const backend = connect(Number(upstream.port), '127.0.0.1');
    socket.on('error', () => backend.destroy());
    backend.on('error', () => socket.destroy());
    socket.on('close', () => backend.destroy());
    backend.on('close', () => socket.destroy());
    const headers = Object.entries(req.headers)
      .filter(([k]) => /^(sec-websocket-(key|version|protocol|extensions)$|x-playwright-)/i.test(k))
      .map(([k, v]) => `${k}: ${v}`);
    backend.write(
      [
        `GET ${upstream.pathname}${query} HTTP/1.1`,
        `Host: ${upstream.host}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        ...headers,
        '',
        '',
      ].join('\r\n'),
    );
    backend.write(head);
    socket.pipe(backend).pipe(socket);
  });
  try {
    front.listen(options.port ?? 0, '127.0.0.1');
    await once(front, 'listening');
    server.once('close', () => {
      forget();
      front.close();
    });
    const child = server.process();
    if (child.exitCode !== null || child.signalCode !== null) throw Error('Browser exited during startup');
    const addr = front.address();
    if (!addr || typeof addr === 'string') {
      throw Error('Missing gateway');
    }
    endpoint = `ws://127.0.0.1:${addr.port}${path}`;
    return { server, endpoint, stop };
  } catch (e) {
    front.close();
    await stop('startup-error').catch(() => {});
    throw e;
  }
}
async function startProxy(binary: string) {
  if (!env.MW_SUT_ORIGIN) {
    throw Error('MW_SUT_ORIGIN required');
  }
  const args = [
    env.MW_NO_ASSET_CACHE ? '--asset-cache=false' : '--asset-cache',
    `--sut-origin=${env.MW_SUT_ORIGIN}`,
  ];
  if (packed) {
    args.push('--pack-renderers', `--renderer-limit=${limit}`);
  }
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  child.once('error', (e) => lines.emit('error', e));
  const timer = setTimeout(() => child.kill(), 10000);
  try {
    for await (const line of lines) {
      const data: { server: string; reverse: string; origins?: string[]; pin?: string } = JSON.parse(line);
      if (!data.server || !data.reverse) {
        throw Error('Invalid proxy');
      }
      return { ...data, child };
    }
    throw Error('Proxy exited');
  } catch (e) {
    child.kill();
    throw e;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdout.resume();
  }
}
type ProxyInfo = Awaited<ReturnType<typeof startProxy>>;
function shell() {
  const path =
    env.MW_REAL_CHROME ??
    env.CHROME_BIN ??
    chromium
      .executablePath()
      .replace('/chromium-', '/chromium_headless_shell-')
      .replace('/chrome-linux64/chrome', '/chrome-headless-shell-linux64/chrome-headless-shell');
  return existsSync(path) ? path : undefined;
}
function canShim(options: Options) {
  return (
    process.platform === 'linux' && options.headless !== false && !options.channel && !options.executablePath
  );
}
function prepare(options: Options, proxy?: Pick<ProxyInfo, 'pin' | 'server'>) {
  const args = [
    ...(options.args ?? []),
    '--disable-dev-shm-usage',
    '--disable-features=BackForwardCache,MediaRouter,Translate',
  ];
  checkOptions(options);
  if (packed) {
    args.push(`--renderer-process-limit=${limit}`, '--disable-site-isolation-trials');
  }
  if (flags.includes('--fast-headless')) {
    args.push(
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false',
    );
  }
  if (proxy) {
    if (proxy.pin) args.push(`--ignore-certificate-errors-spki-list=${proxy.pin}`);
    if (!packed && proxy.server) options.proxy = { server: proxy.server };
  }
  return withShim(options, args);
}
function withShim(options: Options, args: string[]) {
  if (env.MW_CDP_SHIM && canShim(options)) {
    const chrome = shell();
    if (chrome) {
      options.env = { ...env, MW_REAL_CHROME: chrome, MW_PIPE_FORMAT: 'cbor', ...options.env };
      options.executablePath = env.MW_CDP_SHIM;
    } else if (env.MW_REQUIRE_CBOR) throw Error('Missing matching Chromium headless shell');
  }
  return { ...options, args };
}
export async function launchProfile(options: LaunchOptions, pin: string, headers?: Record<string, string>) {
  const launch = prepare({ ...options }, { pin, server: '' });
  if (
    !env.MW_CDP_SHIM ||
    !canShim(options) ||
    (env.MW_PIPE_FORMAT !== undefined && env.MW_PIPE_FORMAT !== 'cbor') ||
    launch.executablePath !== env.MW_CDP_SHIM ||
    launch.env?.MW_PIPE_FORMAT !== 'cbor'
  ) {
    throw Error('Packed profiles require the CBOR shim');
  }
  const dir = await mkdtemp(join(tmpdir(), 'mw-cache-'));
  const cleanup = () => rm(dir, { force: true, recursive: true, maxRetries: 5 });
  try {
    const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
      ...launch,
      ...contextDefaults,
      args: [...launch.args, `--disk-cache-dir=${join(dir, 'cache')}`, '--enable-automation'],
      extraHTTPHeaders: headers,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= context.close().finally(cleanup));
    context.once('close', () => void close().catch(() => {}));
    return { context, close };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
type Root = { ready: ReturnType<typeof gateway>; clients: Set<MessagePort> };
export class Supervisor {
  roots = new Map<string, Root>();
  proxy?: Promise<ProxyInfo>;
  closed = false;
  async start() {
    const binary = packed ? (env.MW_PACKED_PROXY ?? env.MW_ASSET_PROXY) : env.MW_ASSET_PROXY;
    if (packed && (!binary || !env.MW_CDP_SHIM)) {
      throw Error('Packed renderers require mw-asset-proxy and mw-cdp-shim');
    }
    if (!binary) {
      return;
    }
    const proxy = await startProxy(binary);
    proxy.child.once('exit', () => {
      this.proxy = undefined;
      for (const root of this.roots.values()) {
        void root.ready.then((r) => r.stop('proxy-exit')).catch(() => {});
      }
      this.roots.clear();
    });
    return proxy;
  }
  // @provenance rule: rule_mw_pool_flight
  private reserve(id: string, options: Options, port: MessagePort, proxy?: ProxyInfo) {
    let root = this.roots.get(id);
    const forget = () => {
      if (this.roots.get(id) === root) this.roots.delete(id);
    };
    if (!root) {
      root = { ready: gateway(prepare(options, proxy), forget), clients: new Set() };
      this.roots.set(id, root);
      root.ready.catch(forget);
    }
    root.clients.add(port);
    return { ...root, forget };
  }
  async serve({ key, options, port }: Launch) {
    let abandoned = false;
    const abandon = () => { abandoned = true; };
    port.once('close', abandon);
    try {
      if (env.MW_ASSET_PROXY || packed) {
        this.proxy ??= this.start()
          .then((p) => {
            if (!p) {
              throw Error('Missing proxy');
            }
            return p;
          })
          .catch((e) => {
            this.proxy = undefined;
            throw e;
          });
      }
      const proxy = await this.proxy;
      if (abandoned) return;
      if (this.closed) {
        throw Error('Supervisor closed');
      }
      const { clients, ready, forget } = this.reserve(key ?? crypto.randomUUID(), options, port, proxy);
      const { endpoint, stop } = await ready;
      port.off('close', abandon);
      const release = async () => {
        if (!clients.delete(port)) return;
        if (!clients.size) {
          forget();
          await stop('last-client').catch(() => {});
        }
        port.postMessage('closed');
        port.close();
      };
      if (abandoned) return release();
      port.once('close', release);
      port.once('message', release);
      const origins = packed ? proxy?.origins?.map((origin) => `${origin}#${proxy.pin ?? ''}`) : undefined;
      port.postMessage({ endpoint, origins });
      port.unref();
    } catch (error) {
      port.postMessage({ error });
      port.close();
    }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.roots.values()].map(async (root) => (await root.ready).stop('shutdown')));
    const proxy = await this.proxy?.catch(() => undefined);
    if (!proxy) {
      return;
    }
    try {
      if (env.MW_RESULT) {
        const stats = await fetch(proxy.server + '/__mw/stats', { signal: AbortSignal.timeout(3000) })
          .then((r) => (r.ok ? r.text() : undefined))
          .catch(() => undefined);
        if (stats) {
          await writeFile(env.MW_RESULT + '.stats', stats);
        }
      }
    } finally {
      await stopProxy(proxy.child);
    }
  }
}
async function stopProxy(child: ProxyInfo['child']) {
  for (const signal of ['SIGINT', 'SIGKILL'] as const) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const done = once(child, 'exit', { signal: AbortSignal.timeout(1500) }).catch(() => {});
    child.kill(signal);
    await done;
  }
}
