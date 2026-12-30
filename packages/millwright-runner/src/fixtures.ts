import { AsyncLocalStorage } from 'node:async_hooks';
import { rm } from 'node:fs/promises';
import type { Video } from 'playwright-core';
import {
  request,
  type Browser,
  type BrowserContext,
  type Page,
  type BrowserContextOptions,
} from 'playwright-core';
import { parse } from 'acorn';
import { resolve } from 'node:path';
import { Deadline, errorOf, type ActiveTest, type Body, type Use, type Values, type Definitions } from './dsl.ts';
import { pool, firefox, webkit } from './client.ts';
import { packed } from './engine.ts';
import { phase } from './shadow.ts';
import { packedContext } from './packed.ts';
import { validate, beforeClose } from './isolation.ts';
const env = process.env;
const common =
  'baseURL extraHTTPHeaders httpCredentials ignoreHTTPSErrors proxy storageState userAgent clientCertificates'.split(
    ' ',
  );
const contextKeys = common.concat(
  'acceptDownloads bypassCSP colorScheme contrast deviceScaleFactor forcedColors geolocation hasTouch isMobile javaScriptEnabled locale offline permissions recordHar recordVideo reducedMotion screen serviceWorkers strictSelectors timezoneId viewport'.split(
    ' ',
  ),
);
function contextOptions(options: Use, api = false): BrowserContextOptions {
  const merged = { ...options, ...options.contextOptions };
  validate(merged);
  if (typeof merged.storageState === 'string') {
    merged.storageState = resolve(options.configDir ?? '.', merged.storageState);
  }

  const keys = api ? common : contextKeys;
  return Object.fromEntries(Object.entries(merged).filter(([k]) => keys.includes(k)));
}
function recording(option: Use['trace'], retry: number) {
  const mode = typeof option === 'string' ? option : (option?.mode ?? 'off');
  const capture =
    ['on', 'retain-on-failure'].includes(mode) ||
    (mode === 'on-first-retry' && retry === 1) ||
    (mode === 'on-all-retries' && retry > 0) ||
    (['retain-on-first-failure', 'on-first-failure'].includes(mode) && !retry);
  return { capture, retain: mode.startsWith('retain-') || mode === 'on-first-failure' };
}
type Provide<T> = (value: T) => Promise<void>;
async function withContext(options: Use, browser: Browser, use: Provide<BrowserContext>, info: ActiveTest) {
  phase(info.attemptId, 'context');
  const { config, context, trace, video } = await openContext(options, browser, info);
  phase(info.attemptId, 'setup');
  const videos: Video[] = [];
  const path = info.outputPath('trace.zip');
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= context.tracing.stop({ path }));
  try {
    if (options.actionTimeout !== undefined) {
      context.setDefaultTimeout(options.actionTimeout);
    }
    if (options.navigationTimeout !== undefined) {
      context.setDefaultNavigationTimeout(options.navigationTimeout);
    }
    if (trace.capture) {
      await context.tracing.start({
        screenshots: true,
        snapshots: true,
        ...(typeof options.trace === 'object' ? options.trace : {}),
      });
      beforeClose.set(context, stop);
    }
    if (config.recordVideo) {
      context.on('page', (page) => {
        const v = page.video();
        if (v) {
          videos.push(v);
        }
      });
    }
    await use(context);
  } finally {
    await context.close();
  }
  const keep = (retain?: boolean) => info.status !== 'skipped' && (!retain || info.status !== info.expectedStatus);
  if (trace.capture) {
    if (keep(trace.retain)) {
      info.attachments.push({ name: 'trace', path, contentType: 'application/zip' });
    } else {
      await rm(path, { force: true });
    }
  }
  for (const [index, v] of videos.entries()) {
    if (keep(video.retain)) {
      const path = info.outputPath('video-' + index + '.webm');
      await v.saveAs(path);
      info.attachments.push({ name: 'video', path, contentType: 'video/webm' });
    } else {
      await v.delete();
    }
  }
  if (config.recordHar) {
    info.attachments.push({ name: 'har', path: resolve(config.recordHar.path), contentType: 'application/json' });
  }
}
async function openContext(options: Use, browser: Browser, info: ActiveTest) {
  const config = contextOptions(options);
  const trace = recording(options.trace, info.retry),
    video = recording(options.video, info.retry);
  if (video.capture) {
    config.recordVideo = {
      dir: info.scratch,
      size: typeof options.video === 'object' ? options.video.size : undefined,
    };
  }
  const context = packed
    ? await packedContext(
        browser,
        config,
        pool.origins?.[info.parallelIndex],
        trace.capture || video.capture || !!config.recordHar,
      )
    : await browser.newContext(config);
  return { config, context, trace, video };
}
async function exposeClock(page: Page) {
  const factor = Number(env.MW_TIMEWARP_FACTOR);
  if (!factor || !env.MW_CDP_SHIM) {
    return;
  }
  function describeClock(scale: number) {
    if (Reflect.get(globalThis, Symbol.for('millwright.timewarp'))) {
      Object.defineProperty(globalThis, '__MILLWRIGHT_TIMEWARP_INSTALLED__', {
        value: scale,
        configurable: true,
      });
    }
  }
  await page.addInitScript(describeClock, factor);
  await page.evaluate(describeClock, factor);
}
async function browserFor(options: Use) {
  const launch = { headless: options.headless, channel: options.channel, ...options.launchOptions };
  if (options.browserName === 'firefox' || options.browserName === 'webkit') {
    return (options.browserName === 'firefox' ? firefox : webkit).launch(launch);
  }
  return pool.get(launch);
}
function captureShot(mode: string | undefined, failed: boolean, retry: number) {
  return mode === 'on' || (failed && (mode === 'only-on-failure' || (mode === 'on-first-failure' && !retry)));
}
function builtins(options: Use): Values {
  return {
    browserName: 'chromium',
    ...Object.fromEntries(contextKeys.map((key) => [key, undefined])),
    contextOptions: undefined,
    ...options,
    browser: [
      async ({}, use: Provide<Browser>) => {
        const browser = await browserFor(options);
        try {
          await use(browser);
        } finally {
          if (options.browserName === 'firefox' || options.browserName === 'webkit') {
            await browser.close();
          }
        }
      },
      { scope: 'worker' },
    ],
    context: async (
      { browser, ...resolved }: { browser: Browser },
      use: Provide<BrowserContext>,
      info: ActiveTest,
    ) => withContext({ ...options, ...resolved }, browser, use, info),
    page: async ({ context }: { context: BrowserContext }, use: Provide<unknown>, info: ActiveTest) => {
      phase(info.attemptId, 'page');
      const page = await context.newPage();
      phase(info.attemptId, 'setup');
      if (options.exposeClock !== false && env.MW_EXPOSE_CLOCK !== '0') {
        await exposeClock(page);
      }
      await use(page);
      const shot = typeof options.screenshot === 'string' ? { mode: options.screenshot } : options.screenshot;
      const failed = info.status !== info.expectedStatus;
      if (info.status !== 'skipped' && !page.isClosed() && captureShot(shot?.mode, failed, info.retry)) {
        const path = info.outputPath(failed ? 'test-failed-1.png' : 'test-finished-1.png');
        await page.screenshot({ path, fullPage: shot?.fullPage });
        info.attachments.push({ name: 'screenshot', path, contentType: 'image/png' });
        if (failed) {
          await info.attach('error-context', {
            body: await page.locator('body').ariaSnapshot(),
            contentType: 'text/markdown',
          });
        }
      }
    },
    request: async (resolved: Use, use: Provide<unknown>) => {
      const client = await request.newContext(contextOptions({ ...options, ...resolved }, true));
      try {
        await use(client);
      } finally {
        await client.dispose();
      }
    },
  };
}
function expression(fn: Function) {
  const source = fn.toString();
  if (source.includes('[native code]')) {
    return;
  }
  let tree;
  try {
    tree = parse(`(${source})`, { ecmaVersion: 'latest' });
  } catch {
    tree = parse(`({${source}})`, { ecmaVersion: 'latest' });
  }
  const statement = tree.body[0];
  if (statement.type !== 'ExpressionStatement') {
    return;
  }
  const expr = statement.expression;
  const prop = expr.type === 'ObjectExpression' ? expr.properties[0] : undefined;
  return prop?.type === 'Property' ? prop.value : expr;
}
function dependencies(fn: Function) {
  const value = expression(fn);
  if (!value || (value.type !== 'FunctionExpression' && value.type !== 'ArrowFunctionExpression')) {
    return [];
  }
  const first = value.params[0];
  const param = first?.type === 'AssignmentPattern' ? first.left : first;
  if (param?.type !== 'ObjectPattern') {
    return [];
  }
  return param.properties.flatMap((p) => {
    if (p.type === 'RestElement') {
      return [];
    }
    if (p.key.type === 'Identifier') {
      return [p.key.name];
    }
    if (p.key.type === 'Literal') {
      return [String(p.key.value)];
    }
    throw Error('Unsupported fixture key');
  });
}
type Factory = (args: Values, use: Provide<unknown>, info: ActiveTest) => unknown;
function factory(value: unknown): value is Factory {
  return typeof value === 'function';
}
function tuple(value: unknown): value is [unknown, { scope?: string; auto?: boolean; option?: boolean }] {
  return Array.isArray(value) && value.length === 2 && value[1] !== null && typeof value[1] === 'object';
}
export const fixtureScope = new AsyncLocalStorage<Scope>();
export class Scope {
  closed = false;
  cache = new Map<string, unknown>();
  cleanup: (() => Promise<void>)[] = [];
  disconnected() {
    for (const [key, value] of this.cache) {
      if (
        key.startsWith('browser:') &&
        value &&
        typeof value === 'object' &&
        'isConnected' in value &&
        typeof value.isConnected === 'function' &&
        !value.isConnected()
      ) {
        return true;
      }
    }
    return false;
  }
  async start(name: string, fn: Factory, args: Values, info: ActiveTest) {
    const ready = Promise.withResolvers<unknown>();
    const release = Promise.withResolvers<void>();
    let called = false;
    const done = fixtureScope.run(this, () =>
      Promise.resolve().then(() =>
        fn(
          args,
          async (value) => {
            if (called) {
              throw Error('Cannot provide fixture value for the second time');
            }
            called = true;
            ready.resolve(value);
            await release.promise;
          },
          info,
        ),
      ),
    );
    done.then(() => ready.reject(Error(`use() was not called in fixture "${name.split(':')[0]}"`)), ready.reject);
    const value = await ready.promise;
    const dispose = async () => {
      release.resolve();
      await done;
    };
    if (this.closed) {
      await dispose();
      throw Error('Scope closed');
    }
    this.cleanup.push(dispose);
    this.cache.set(name, value);
    return value;
  }
  async close(info: ActiveTest) {
    this.closed = true;
    const until = Date.now() + info.teardownBudget();
    for (const dispose of this.cleanup.splice(0).reverse()) {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => timeout.reject(new Deadline('Fixture teardown timeout')),
        Math.max(1, until - Date.now()),
      );
      try {
        await Promise.race([dispose(), timeout.promise]);
      } catch (error) {
        info.record(errorOf(error));
      } finally {
        clearTimeout(timer);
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
  definitions: Definitions = new Map();
  options: Use;
  constructor(worker: Scope, info: ActiveTest, definitions: Definitions, options: Use, overrides: Use = {}) {
    this.worker = worker;
    this.info = info;
    this.options = options;
    for (const [name, value] of Object.entries(builtins(options))) {
      this.definitions.set(name, [value]);
    }
    for (const [name, values] of definitions) {
      const stack = this.definitions.get(name) ?? [];
      for (const value of values) {
        const previous = stack.at(-1);
        if (tuple(previous)) {
          stack.push(tuple(value) ? [value[0], { ...previous[1], ...value[1] }] : [value, previous[1]]);
        } else {
          stack.push(value);
        }
      }
      if (Object.hasOwn(overrides, name) && overrides[name] !== undefined) {
        const last = stack.at(-1);
        stack.push(tuple(last) ? [overrides[name], last[1]] : overrides[name]);
      }
      this.definitions.set(name, stack);
    }
  }
  layer(name: string, chain: string[]) {
    const defs = this.definitions.get(name);
    if (!defs) {
      const caller = chain.at(-1)?.split(':')[0];
      throw Error(`${caller ? `Fixture "${caller}"` : 'Test'} has unknown parameter "${name}".`);
    }
    const parent = chain.at(-1);
    const index = parent?.startsWith(name + ':') ? Number(parent.slice(name.length + 1)) - 1 : defs.length - 1;
    const key = `${name}:${index}`;
    if (index < 0) {
      throw Error(`Fixture "${name}" references itself, but does not have a base implementation.`);
    }
    if (chain.includes(key)) {
      const cycle = [...chain.slice(chain.indexOf(key)), key].map((k) => `"${k.split(':')[0]}"`);
      throw Error(`Fixtures ${cycle.join(' -> ')} form a dependency cycle:`);
    }
    const def = defs[index];
    const scope = tuple(def) ? def[1].scope : undefined;
    if (scope && !['test', 'worker'].includes(scope)) {
      throw Error(`Fixture "${name}" has unknown { scope: '${scope}' }`);
    }
    return { key, def };
  }
  async resolve(name: string, chain: string[], workerOnly: boolean): Promise<unknown> {
    const { key, def } = this.layer(name, chain);
    const [value, flags] = tuple(def) ? def : [def, {}];
    if (flags.option && this.options[name] !== undefined && !factory(this.options[name])) {
      return this.options[name];
    }
    if (!factory(value)) {
      return value;
    }
    const worker = flags.scope === 'worker' || (name === 'browser' && !flags.scope);
    if (workerOnly && !worker) {
      throw Error(`Worker cannot depend on ${name}`);
    }
    const scope = worker ? this.worker : this.local;
    if (scope.cache.has(key)) {
      return scope.cache.get(key);
    }
    const args = await this.args(value, [...chain, key], worker);
    return scope.start(key, value, args, this.info);
  }
  async args(fn: Function, chain: string[], worker: boolean) {
    const args: Values = {};
    const names = dependencies(fn);
    const key = chain.at(-1);
    if (key === 'context:0' || key === 'request:0') {
      names.push('contextOptions', ...(key === 'context:0' ? contextKeys : common));
    }
    for (const name of names) {
      args[name] = await this.resolve(name, chain, worker);
    }
    return args;
  }
  async auto() {
    for (const worker of [true, false]) {
      for (const [name, stack] of this.definitions) {
        const value = stack.at(-1);
        if (tuple(value) && value[1].auto && (value[1].scope === 'worker') === worker) {
          await this.resolve(name, [], false);
        }
      }
    }
  }
  async invoke(body: Body, worker = false) {
    if (!worker) {
      return void (await body(await this.args(body, [], false), this.info));
    }
    const hooks = new Fixtures(this.worker, this.info, new Map(), this.options);
    hooks.definitions = this.definitions;
    try {
      await body(await hooks.args(body, [], false), this.info);
    } finally {
      await hooks.local.close(this.info);
    }
  }
}
