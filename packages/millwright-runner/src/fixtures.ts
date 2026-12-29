import { chromium, request } from 'playwright-core';
import type { Browser, BrowserServer, BrowserContext, LaunchOptions, Page } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { errorOf, type ActiveTest, type Body, type Use, type Values } from './dsl.ts';

const env = process.env;
async function startProxy(binary: string) {
  if (!env.MW_SUT_ORIGIN) {
    throw Error('MW_SUT_ORIGIN required for asset proxy');
  }
  const child = spawn(binary, ['--asset-cache', `--sut-origin=${env.MW_SUT_ORIGIN}`], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  child.on('error', (e) => lines.emit('error', e));
  try {
    for await (const line of lines) {
      const { server, pin }: { server: string; pin: string } = JSON.parse(line);
      if (!server || !pin) {
        throw Error('Invalid asset proxy response');
      }
      return { child, server, pin };
    }
    throw Error('Asset proxy exited before ready');
  } catch (e) {
    child.kill();
    throw e;
  }
}
class BrowserPool {
  pending?: Promise<Browser>;
  server?: BrowserServer;
  proxy?: Awaited<ReturnType<typeof startProxy>>;
  async launch(options: LaunchOptions) {
    const shim = env.MW_CDP_SHIM;
    const args = [...(options.args ?? [])];
    if (process.argv.includes('--fast-headless')) {
      args.push(
        '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4,imagesEnabled=false',
      );
    }
    if (env.MW_ASSET_PROXY) {
      this.proxy ??= await startProxy(env.MW_ASSET_PROXY);
      options = { ...options, proxy: { server: this.proxy.server } };
      args.push(`--ignore-certificate-errors-spki-list=${this.proxy.pin}`);
    }
    if (!shim) {
      return chromium.launch({ ...options, args });
    }
    await this.server?.close();
    this.server = await chromium.launchServer({ ...options, args, executablePath: shim });
    return chromium.connect(this.server.wsEndpoint());
  }
  async get(options: LaunchOptions = {}) {
    this.pending ??= this.launch(options)
      .then((browser) => {
        browser.once('disconnected', () => {
          this.pending = undefined;
        });
        return browser;
      })
      .catch((e) => {
        this.pending = undefined;
        throw e;
      });
    return this.pending;
  }
  async close() {
    try {
      await (await this.pending)?.close();
    } finally {
      this.proxy?.child.kill('SIGINT');
      await this.server?.close();
    }
  }
}
export const pool = new BrowserPool();
function contextOptions(options: Use) {
  const { trace, screenshot, launchOptions, contextOptions, ...rest } = options;
  const merged = { ...rest, ...contextOptions };
  if (
    process.argv.includes('--strict-isolation') &&
    (merged.ignoreHTTPSErrors || merged.clientCertificates?.length)
  ) {
    throw Error('Strict isolation disallows ignoreHTTPSErrors and clientCertificates');
  }
  return merged;
}
type Provide<T> = (value: T) => Promise<void>;
async function withContext(options: Use, browser: Browser, use: Provide<BrowserContext>, info: ActiveTest) {
  const context = await browser.newContext(contextOptions(options));
  try {
    const trace = options.trace === 'on' || options.trace === 'retain-on-failure';
    if (trace) {
      await context.tracing.start({ screenshots: true, snapshots: true });
    }
    await use(context);
    if (trace) {
      const save = options.trace === 'on' || info.status !== info.expectedStatus;
      await context.tracing.stop(save ? { path: info.outputPath('trace.zip') } : {});
      if (save) {
        info.attachments.push({
          name: 'trace',
          path: info.outputPath('trace.zip'),
          contentType: 'application/zip',
        });
      }
    }
  } finally {
    await context.close();
  }
}
async function exposeClock(page: Page) {
  const factor = Number(env.MW_TIMEWARP_FACTOR);
  if (!factor || !env.MW_CDP_SHIM) {
    return;
  }
  function describeClock(scale: number) {
    if (Reflect.get(globalThis, Symbol.for('millwright.timewarp'))) {
      Object.defineProperty(globalThis, '__MILLWRIGHT_TIMEWARP_INSTALLED__', { value: scale });
    }
  }
  await page.addInitScript(describeClock, factor);
  await page.evaluate(describeClock, factor);
}
function builtins(options: Use): Values {
  return {
    browserName: 'chromium',
    ...options,
    browser: [
      async ({}, use: Provide<Browser>) => use(await pool.get(options.launchOptions)),
      { scope: 'worker' },
    ],
    context: async ({ browser }: { browser: Browser }, use: Provide<BrowserContext>, info: ActiveTest) =>
      withContext(options, browser, use, info),
    page: async ({ context }: { context: BrowserContext }, use: Provide<unknown>, info: ActiveTest) => {
      const page = await context.newPage();
      await exposeClock(page);
      await use(page);
      const failed = info.status !== info.expectedStatus;
      if (
        !page.isClosed() &&
        (options.screenshot === 'on' || (failed && options.screenshot === 'only-on-failure'))
      ) {
        const path = info.outputPath(failed ? 'test-failed-1.png' : 'test-finished-1.png');
        await page.screenshot({ path });
        info.attachments.push({ name: 'screenshot', path, contentType: 'image/png' });
        if (failed) {
          await info.attach('error-context', {
            body: await page.locator('body').ariaSnapshot(),
            contentType: 'text/markdown',
          });
        }
      }
    },
    request: async ({}, use: Provide<unknown>) => {
      const client = await request.newContext(contextOptions(options));
      try {
        await use(client);
      } finally {
        await client.dispose();
      }
    },
  };
}
function dependencies(fn: Function) {
  const source = fn.toString().replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const params = source.match(/^[^(]*\(\s*\{([^}]*)\}/)?.[1] ?? '';
  return params
    .split(',')
    .map((part) => part.split(/[:=]/)[0].trim())
    .filter(Boolean);
}
type Factory = (args: Values, use: Provide<unknown>, info: ActiveTest) => unknown;
function factory(value: unknown): value is Factory {
  return typeof value === 'function';
}
function tuple(value: unknown): value is [unknown, { scope?: string; auto?: boolean; option?: boolean }] {
  return Array.isArray(value) && value.length === 2 && value[1] !== null && typeof value[1] === 'object';
}
export class Scope {
  cache = new Map<string, unknown>();
  cleanup: (() => Promise<void>)[] = [];
  async start(name: string, fn: Factory, args: Values, info: ActiveTest) {
    const ready = Promise.withResolvers<unknown>();
    const release = Promise.withResolvers<void>();
    let called = false;
    const done = Promise.resolve().then(() =>
      fn(
        args,
        async (value) => {
          if (called) {
            throw Error(`Fixture ${name} called use twice`);
          }
          called = true;
          ready.resolve(value);
          await release.promise;
        },
        info,
      ),
    );
    done.then(() => ready.reject(Error(`Fixture ${name} did not call use`)), ready.reject);
    const value = await ready.promise;
    this.cleanup.push(async () => {
      release.resolve();
      await done;
    });
    this.cache.set(name, value);
    return value;
  }
  async close(info: ActiveTest) {
    for (const dispose of this.cleanup.reverse()) {
      try {
        await dispose();
      } catch (error) {
        info.record(errorOf(error));
      }
    }
    this.cleanup = [];
    this.cache.clear();
  }
}
export class Fixtures {
  local = new Scope();
  worker: Scope;
  info: ActiveTest;
  definitions: Values;
  options: Use;
  constructor(worker: Scope, info: ActiveTest, definitions: Values, options: Use) {
    if (!pool.pending && !Object.hasOwn(definitions, 'browser')) {
      worker.cache.delete('browser');
    }
    this.worker = worker;
    this.info = info;
    this.options = options;
    this.definitions = { ...builtins(options), ...definitions };
  }
  async resolve(name: string, chain: string[], workerOnly: boolean): Promise<unknown> {
    if (chain.includes(name)) {
      throw Error(`Fixture cycle: ${[...chain, name].join(' -> ')}`);
    }
    if (!Object.hasOwn(this.definitions, name)) {
      throw Error(`Unknown fixture ${name}`);
    }
    const def = this.definitions[name];
    const [value, flags] = tuple(def) ? def : [def, {}];
    if (flags.option && Object.hasOwn(this.options, name)) {
      return this.options[name];
    }
    if (!factory(value)) {
      return value;
    }
    const worker = flags.scope === 'worker';
    if (workerOnly && !worker) {
      throw Error(`Worker cannot depend on ${name}`);
    }
    const scope = worker ? this.worker : this.local;
    if (scope.cache.has(name)) {
      return scope.cache.get(name);
    }
    const args = await this.args(value, [...chain, name], worker);
    return scope.start(name, value, args, this.info);
  }
  async args(fn: Function, chain: string[], worker: boolean) {
    const args: Values = {};
    for (const name of dependencies(fn)) {
      args[name] = await this.resolve(name, chain, worker);
    }
    return args;
  }
  async auto() {
    for (const [name, value] of Object.entries(this.definitions)) {
      if (tuple(value) && value[1].auto) {
        await this.resolve(name, [], false);
      }
    }
  }
  async invoke(body: Body, worker = false) {
    await body(await this.args(body, [], worker), this.info);
  }
}
