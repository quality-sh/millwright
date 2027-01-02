import { AsyncLocalStorage } from 'node:async_hooks';
import { rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Zip } from './zip.ts';
import { createHash } from 'node:crypto';
import playwright from './browser.ts';
import { testIdAttribute } from './test-ids.ts';
import type { LaunchOptions, Video } from 'playwright-core';
import { request, type Browser, type BrowserContext, type Page, type BrowserContextOptions } from 'playwright-core';
import { parse } from 'acorn';
import { resolve, relative } from 'node:path';
import {
  caller,
  tracking,
  step,
  type Hook,
  stepContext,
  suppressSteps,
  fixtureLocations,
  overridesFor,
  Deadline,
  TimeBudget,
  errorOf,
  type ActiveTest,
  type Body,
  type Spec,
  type Use,
  type Values,
  type Definitions,
  type FixtureList,
  type FixtureFlags as Flags,
  tuple,
} from './dsl.ts';
import { pool, firefox, webkit, launchDefaults } from './client.ts';
import { contextDefaults } from './defaults.ts';
import { packed } from './engine.ts';
import { isSharedContext, packedContext } from './packed.ts';
import { applyTimeouts, validate, beforeClose, observe, tracingOwners } from './isolation.ts';
const env = process.env;
const common =
  'baseURL extraHTTPHeaders httpCredentials ignoreHTTPSErrors proxy storageState userAgent clientCertificates'.split(
    ' ',
  );
const contextFixtures = common.concat(
  'acceptDownloads bypassCSP colorScheme deviceScaleFactor geolocation hasTouch isMobile javaScriptEnabled locale offline permissions serviceWorkers timezoneId viewport'.split(' '),
);
const browserOnly = 'contrast forcedColors recordHar recordVideo reducedMotion screen strictSelectors'.split(' ');
const contextKeys = contextFixtures.concat(browserOnly);
const fromLaunch = Symbol('launchOptions');
const fromContext = Symbol('contextOptions');
function contextDefault(name: string, value: unknown) {
  if (name === 'viewport') return value === undefined ? { ...contextDefaults.viewport } : value;
  if (name === 'colorScheme' && value === null) return null;
  return Object.hasOwn(contextDefaults, name) ? value ?? Reflect.get(contextDefaults, name) : value;
}
function contextOptions(options: Use, api = false): BrowserContextOptions {
  const keys = api ? common : contextKeys;
  const merged = { ...options.contextOptions };
  for (const key of keys) {
    if (options[key] !== undefined) Reflect.set(merged, key, options[key]);
  }
  validate(merged);
  if (typeof merged.storageState === 'string') {
    merged.storageState = resolve(options.configDir ?? '.', merged.storageState);
  }

  return api ? Object.fromEntries(Object.entries(merged).filter(([k]) => keys.includes(k))) : merged;
}
function recording(option: Use['trace'], retry: number) {
  const mode = typeof option === 'string' ? option : (option?.mode ?? 'off');
  const capture =
    ['on', 'retain-on-failure', 'retain-on-failure-and-retries'].includes(mode) ||
    (mode === 'on-first-retry' && retry === 1) ||
    (mode === 'on-all-retries' && retry > 0) ||
    (['retain-on-first-failure', 'on-first-failure'].includes(mode) && !retry);
  return { capture, retain: retain(mode, retry) };
}
function retain(mode: string, retry: number) {
  return (mode.startsWith('retain-') && !(retry && mode.endsWith('-and-retries'))) || mode === 'on-first-failure';
}
async function archive(info: ActiveTest, paths: string[]) {
  const events = info.traceEvents ?? [], zip = new Zip(events);
  const header = {
    type: 'context-options',
    version: 8,
    origin: 'testRunner',
    browserName: '',
    options: {},
    platform: process.platform,
    wallTime: info.started,
    monotonicTime: performance.now() - info.duration,
    sdkLanguage: 'javascript',
    testTimeout: info.timeout,
  };
  await resources(info, zip);
  zip.text('test.trace', [header, ...events].map(e => JSON.stringify(e)).join('\n') + '\n');
  for (const [i, path] of paths.filter(existsSync).entries()) zip.merge(await readFile(path), i);
  const path = info.outputPath('trace.zip');
  await writeFile(path, zip.finish());
  info.attachments.push({ name: 'trace', path, contentType: 'application/zip' });
}
async function resources(info: ActiveTest, zip: Zip) {
  const options = info.project.use?.trace;
  if (typeof options !== 'object' || options.attachments !== false) {
    for (const event of info.traceEvents ?? []) {
      if (typeof event.attachment !== 'number') continue;
      const a = info.attachments[event.attachment];
      delete event.attachment;
      if (!a) continue;
      const data = a.body ? Buffer.from(a.body) : await readFile(a.path!).catch(() => undefined);
      if (!data) continue;
      const sha1 = createHash('sha1').update(data).digest('hex');
      zip.add('resources/' + sha1, data);
      event.attachments = [{ name: a.name, contentType: a.contentType, sha1 }];
    }
  }
}
// @provenance rule: rule_mw_virtual_artifact_scoping
export class Artifacts {
  contexts = new Set<BrowserContext>();
  owned = new WeakSet<Page>();
  async begin(info: ActiveTest, options: Use) {
    const trace = recording(options.trace, info.retry);
    if (trace.capture) info.traceEvents = [];
    const paths: string[] = [], complete = new Set<string>();
    const shot = typeof options.screenshot === 'string' ? { mode: options.screenshot } : options.screenshot;
    const photos = new Map<Page, Buffer>(), pending = new Map<Page, Promise<void>>();
    const deferred: (() => Promise<void>)[] = [];
    const watched = new Map<BrowserContext, { start: Promise<void>; stop: () => Promise<void> }>();
    const packedPages = new Set<Page>();
    const failed = () => info.status !== 'skipped' && info.status !== info.expectedStatus;
    let snapshot = '';
    let closedSnapshot = '';
    let saving = false;
    const fullPage = shot?.fullPage, mode = shot?.mode;
    const photograph = async (page: Page) => {
      if (page.isClosed()) return;
      const closing = !saving && this.owned.has(page);
      if (failed()) snapshot ||= await snapshotOf(page);
      else if (closing) closedSnapshot = await snapshotOf(page);
      if (captureShot(mode, failed(), info.retry)) {
        const image = await page.screenshot({ fullPage, timeout: 5000 }).catch(() => undefined);
        if (image) photos.set(page, image);
      } else if (closing && captureShot(mode, true, info.retry)) {
        const browser = page.context().browser(), html = await page.content(), viewport = page.viewportSize();
        if (browser) deferred.push(async () => {
          const copy = await browser.newPage({ javaScriptEnabled: false, offline: true, viewport });
          try {
            await copy.route('**/*', route => route.abort());
            await copy.setContent(html, { timeout: 2000, waitUntil: 'domcontentloaded' });
            await photograph(copy);
          } finally { await copy.close(); }
        });
      }
    };
    const capture = (page: Page) => {
      if (!pending.has(page)) pending.set(page, photograph(page).catch(() => {}));
      return pending.get(page)!;
    };
    const watch = (context: BrowserContext) => {
      const known = watched.get(context);
      if (known) return known;
      if (!this.contexts.has(context)) {
        this.contexts.add(context);
        context.once('close', () => this.contexts.delete(context));
      }
      const path = resolve(info.scratch, `${info.attemptId}-${watched.size}.zip`), tracing = context.tracing;
      const start = Promise.resolve().then(async () => {
        if (!trace.capture) return;
        paths.push(path);
        await tracing.start({ screenshots: true, snapshots: true, sources: true, ...(typeof options.trace === 'object' ? options.trace : {}) });
        tracingOwners.add(context);
      });
      const finish = async () => {
        await start;
        try {
          if (trace.capture) {
            await tracing.stop({ path });
            complete.add(path);
          }
        } finally {
          tracingOwners.delete(context);
          await Promise.allSettled(context.pages().map(capture));
        }
      };
      let stopping: Promise<void> | undefined;
      const stop = () => stopping ??= finish();
      const state = { start, stop };
      watched.set(context, state);
      beforeClose.set(context, stop);
      for (const page of context.pages()) beforeClose.set(page, this.owned.has(page) ? stop : () => capture(page));
      return state;
    };
    observe.set(info, async (context, page, owned) => {
      if (isSharedContext(context)) {
        if (page) {
          packedPages.add(page);
          beforeClose.set(page, () => {
            if (!fixtureScope.getStore()?.closed) this.owned.add(page);
            return capture(page);
          });
        }
        return;
      }
      if (page && (owned ?? !watched.has(context))) this.owned.add(page);
      const { start, stop } = watch(context);
      if (page) beforeClose.set(page, this.owned.has(page) ? stop : () => capture(page));
      await start;
    });
    await Promise.allSettled([...this.contexts].map(context => watch(context).start));
    const finishImages = async () => {
      for (const page of packedPages) if (beforeClose.has(page)) void capture(page);
      await Promise.allSettled(pending.values());
      if (failed()) await Promise.allSettled(deferred.map(render => render()));
      await saveImages(info, failed(), photos, snapshot || closedSnapshot);
    };
    return async (cleanup: () => Promise<void>) => {
      saving = true;
      observe.delete(info);
      try {
        await Promise.allSettled([...watched.values()].map(state => state.stop()));
        await finishImages();
        if (failed()) await cleanup();
        if (trace.capture && (!trace.retain || failed()) && info.status !== 'skipped') await archive(info, paths.filter(path => complete.has(path)));
      } finally {
        for (const context of watched.keys()) beforeClose.delete(context);
        for (const page of packedPages) beforeClose.delete(page);
        for (const page of pending.keys()) beforeClose.delete(page);
        await Promise.allSettled(paths.map(path => rm(path, { force: true })));
      }
    };
  }
}
async function snapshotOf(page: Page) {
  return page.locator('body').ariaSnapshot({ timeout: 1000 }).then(text => text || '[]', () => '');
}
async function saveImages(info: ActiveTest, failed: boolean, photos: Map<Page, Buffer>, snapshot: string) {
  if (info.status === 'skipped') return;
  let i = 0;
  for (const image of photos.values()) {
    const path = info.outputPath(`test-${failed ? 'failed' : 'finished'}-${++i}.png`);
    await writeFile(path, image);
    info.attachments.push({ name: 'screenshot', path, contentType: 'image/png' });
  }
  if (!failed || (!snapshot && !info.traceEvents)) return;
  const path = info.outputPath('error-context.md');
  const location = `${relative(info.config.rootDir, info.file)}:${info.line}:${info.column}`;
  await step('Attach "error-context"', 'attach', async () => {
    await writeFile(
      path,
      `# Test info\n\n- Name: ${info.titlePath.slice(2).join(' › ')}\n- Location: ${location}\n\n# Errors\n\n${info.errors.map((e) => e.stack ?? e.message).join('\n')}\n` +
      (snapshot ? `\n# Page snapshot\n\n${snapshot}\n` : ''),
    );
    info.addAttachment({ name: 'error-context', path, contentType: 'text/markdown' });
  });
}
type Provide<T> = (value: T) => Promise<void>;
function bindPackedRelease(browser: Browser, context: BrowserContext) {
  const previous = beforeClose.get(browser);
  const release = () => context.close().finally(previous);
  beforeClose.set(browser, release);
  return () => {
    if (beforeClose.get(browser) !== release) return;
    if (previous) beforeClose.set(browser, previous);
    else beforeClose.delete(browser);
  };
}
async function withContext(options: Use, browser: Browser, use: Provide<BrowserContext>, info: ActiveTest) {
  const { config, context, video } = await openContext(options, browser, info);
  const unbind = packed && bindPackedRelease(browser, context);
  const videos: Video[] = [];
  try {
    if (packed) applyTimeouts(context, info);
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
    if (unbind) unbind();
    await step('Close context', 'pw:api', () => context.close());
  }
  const keep = (retain?: boolean) => info.status !== 'skipped' && (!retain || info.status !== info.expectedStatus);
  for (const [index, v] of videos.entries()) {
    if (keep(video.retain)) {
      const path = info.outputPath(index ? `video-${index}.webm` : 'video.webm');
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
function screenshotEnabled({ screenshot }: Use) {
  const mode = typeof screenshot === 'string' ? screenshot : screenshot?.mode;
  return !!mode && mode !== 'off';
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
        await pool.shared(browser),
        config,
        pool.origins?.[info.parallelIndex],
        trace.capture || video.capture || !!config.recordHar || screenshotEnabled(options),
      )
    : await step('Create context', 'pw:api', () => browser.newContext(config));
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
function launchSettings({ launchOptions, headless, channel }: Use): LaunchOptions {
  const launch = { ...launchOptions };
  if (headless !== undefined) launch.headless = headless;
  if (channel !== undefined) launch.channel = channel;
  return launch;
}
function browserFor(name: unknown, options: LaunchOptions) {
  if (name === 'firefox') return firefox.launch(options);
  if (name === 'webkit') return webkit.launch(options);
  if (name === 'chromium') return pool.get(options);
  throw Error(`Unexpected browserName "${name}", must be one of "chromium", "firefox" or "webkit"`);
}
function captureShot(mode: string | undefined, failed: boolean, retry: number) {
  return mode === 'on' || (failed && (mode === 'only-on-failure' || (mode === 'on-first-failure' && !retry)));
}
function browserAPI() {
  return {
    ...playwright,
    request: new Proxy(playwright.request, {
      get(target, key) {
        return key === 'newContext' ? requestContext : Reflect.get(target, key);
      },
    }),
  };
}
async function requestContext(options?: Parameters<typeof request.newContext>[0]) {
  const client = await step('Create request context', 'pw:api', () => playwright.request.newContext(options));
  return new Proxy(client, {
    get(target, key) {
      const fn = Reflect.get(target, key);
      if (!['get', 'put', 'delete', 'patch', 'post', 'head'].includes(String(key))) return fn;
      return (url: string, ...args: unknown[]) => {
        const path = URL.parse(url, options?.baseURL ?? 'http://localhost')?.pathname ?? url;
        return step(
          `${String(key).toUpperCase()} "${path}"`,
          'pw:api',
          () => Reflect.apply(fn, target, [url, ...args]),
          tracking() ? caller() : undefined,
        );
      };
    },
  });
}
const api = browserAPI();
async function browserName({ defaultBrowserType }: Use, use: Provide<unknown>) {
  await use(defaultBrowserType);
}
async function baseURL({}, use: Provide<string | undefined>) {
  await use(process.env.PLAYWRIGHT_TEST_BASE_URL);
}
function builtins(options: Use): Values {
  const workerOption = { scope: 'worker', option: true };
  const option = { option: true };
  return {
    playwright: [api, { scope: 'worker' }],
    browserName: [browserName, { ...workerOption, box: true }],
    defaultBrowserType: ['chromium', workerOption],
    launchOptions: [{}, workerOption],
    connectOptions: [undefined, workerOption],
    reuseContext: [false, { ...workerOption, box: true }],
    headless: [fromLaunch, workerOption],
    channel: [fromLaunch, workerOption],
    screenshot: ['off', workerOption],
    trace: ['off', workerOption],
    video: ['off', workerOption],
    ...Object.fromEntries(contextFixtures.map((key) => [key, [fromContext, option]])),
    baseURL: [baseURL, { ...option, box: true }],
    contextOptions: [{}, option],
    actionTimeout: [0, option],
    navigationTimeout: [0, option],
    testIdAttribute: ['data-testid', option],
    browser: [
      async ({ browserName, launchOptions, headless, channel }: Use, use: Provide<Browser>) => {
        const settings = launchSettings({ launchOptions, headless, channel });
        const browser = await step('Launch browser', 'pw:api', () => browserFor(browserName, settings));
        try {
          await use(browser);
        } finally {
          if (browserName === 'firefox' || browserName === 'webkit') {
            await browser.close();
          }
        }
      },
      { scope: 'worker' },
    ],
    context: async ({ browser, ...resolved }: { browser: Browser }, use: Provide<BrowserContext>, info: ActiveTest) =>
      withContext({ ...options, ...resolved }, browser, use, info),
    page: async ({ context }: { context: BrowserContext }, use: Provide<unknown>) => {
      const page = await step('Create page', 'pw:api', () => context.newPage());
      if (options.exposeClock !== false && env.MW_EXPOSE_CLOCK !== '0') {
        await exposeClock(page);
      }
      await use(page);
    },
    request: async (resolved: Use, use: Provide<unknown>) => {
      const client = await requestContext(contextOptions({ ...options, ...resolved }, true));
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
const signatures = new WeakMap<Function, string[]>();
function dependencies(fn: Function, builtin: boolean) {
  if (builtin) return parseDependencies(fn, true);
  const names = signatures.get(fn) ?? parseDependencies(fn, false);
  signatures.set(fn, names);
  return names;
}
function parseDependencies(fn: Function, builtin: boolean) {
  const value = expression(fn);
  if (!value || (value.type !== 'FunctionExpression' && value.type !== 'ArrowFunctionExpression')) {
    return [];
  }
  const first = value.params[0];
  const param = first?.type === 'AssignmentPattern' ? first.left : first;
  if (param?.type !== 'ObjectPattern') {
    if (!builtin && param?.type === 'Identifier')
      throw Error(`First argument must use the object destructuring pattern: ${param.name}`);
    return [];
  }
  return param.properties.flatMap((p) => {
    if (p.type === 'RestElement') {
      if (!builtin && first.type === 'ObjectPattern' && p.argument.type === 'Identifier')
        throw Error(
          `Rest property "...${p.argument.name}" is not supported. List all used fixtures explicitly, separated by comma.`,
        );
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
type WorkerInfo = Pick<ActiveTest, 'config' | 'project' | 'workerIndex' | 'parallelIndex'>;
type Factory = (args: Values, use: Provide<unknown>, info: ActiveTest | WorkerInfo) => unknown;
type Provided = { value: unknown };
function factory(value: unknown): value is Factory {
  return typeof value === 'function';
}
const builtinDefinitions = new Map(Object.entries(builtins({})));
function fixtureValue(definition: unknown) {
  return tuple(definition) ? definition[0] : definition;
}
function workerFixture(name: string, first: unknown) {
  const definition = builtinDefinitions.has(name) ? builtinDefinitions.get(name) : first;
  return tuple(definition) && definition[1].scope === 'worker';
}
function workerRegistrations(name: string, layers: unknown[], definitions: number, defaults: Use) {
  const [original, ...overrides] = layers;
  if (!tuple(original) || !original[1].option) return layers.map(fixtureValue);
  const configured = Object.hasOwn(defaults, name);
  const reset = configured && defaults[name] !== undefined ? defaults[name] : original[0];
  const values = configured && definitions ? [original[0], reset] : [original[0]];
  overrides.forEach((layer, index) => {
    const [value, flags] = tuple(layer) ? layer : [layer, undefined];
    values.push(value === undefined ? reset : value);
    if (configured && index + 1 < definitions && flags?.option) values.push(reset);
  });
  return values;
}
export function workerProfiles(defaults: Use = {}) {
  const identities = new Map<unknown, number>();
  function identity(value: unknown) {
    if (!identities.has(value)) identities.set(value, identities.size);
    return identities.get(value)!;
  }
  return (spec: Spec) => {
    const layers = new Map(spec.definitions);
    for (const [name, values] of overridesFor(spec)) {
      layers.set(name, [...(layers.get(name) ?? []), ...values]);
    }
    const profile = [];
    for (const name of [...layers.keys()].sort()) {
      const stack = layers.get(name)!;
      if (!workerFixture(name, stack[0])) continue;
      const builtin = builtinDefinitions.has(name) ? [builtinDefinitions.get(name)] : [];
      const count = builtin.length + (spec.definitions.get(name)?.length ?? 0);
      const values = workerRegistrations(name, [...builtin, ...stack], count, defaults);
      profile.push([name, values.map(identity)]);
    }
    return JSON.stringify(profile);
  };
}
type FixtureSite = ReturnType<typeof caller>;
type Registration = {
  name: string;
  site?: FixtureSite;
  base?: Registration;
  boxed: boolean;
  worker: boolean;
  auto: NonNullable<Flags['auto']>;
  option: boolean;
  deps: string[];
};
function registrationLocation({site}: Registration) {
  return site ? `${relative(process.cwd(),site.file)}:${site.line}:${site.column}` : '<builtin>';
}
function registrationSettings(base: Registration | undefined, flags: Flags | undefined) {
  const worker = flags ? flags.scope === 'worker' : !!base?.worker;
  const auto = flags ? flags.auto ?? false : base?.auto ?? false;
  const option = flags ? !!flags.option : !!base?.option;
  return { worker, auto, option, boxed: !!flags?.box };
}
function registrationConflict(base: Registration, flags?: Flags) {
  if (!flags) return;
  const scope = base.worker ? 'worker' : 'test';
  if ((flags.scope || 'test') !== scope) return `scope: '${scope}'`;
  if ((flags.auto ?? false) !== base.auto) return `auto: '${scope}'`;
  if (flags.option !== undefined && flags.option !== base.option) return `option: ${base.option}`;
}
function fixtureDependencies(fn: Function, key?: string) {
  const context = key === 'context:0';
  const request = key === 'request:0';
  const names = dependencies(fn, context || request);
  if (context || request) names.push('contextOptions', ...(context ? contextFixtures : common));
  return names;
}
function builtinDependencies(name: string, def: unknown) {
  if (name === 'browser') return ['playwright', 'browserName', 'headless', 'channel', 'launchOptions', 'connectOptions'];
  if (name === 'request') return ['playwright'];
  if (name === 'context') return [
    'browser', 'video', 'acceptDownloads', 'bypassCSP', 'clientCertificates', 'colorScheme', 'deviceScaleFactor',
    'extraHTTPHeaders', 'hasTouch', 'geolocation', 'httpCredentials', 'ignoreHTTPSErrors', 'isMobile',
    'javaScriptEnabled', 'locale', 'offline', 'permissions', 'proxy', 'storageState', 'viewport', 'timezoneId',
    'userAgent', 'baseURL', 'contextOptions', 'serviceWorkers',
  ];
  const value = fixtureValue(def);
  if (value === fromContext) return ['contextOptions'];
  if (value === fromLaunch) return ['launchOptions'];
  return factory(value) ? fixtureDependencies(value, `${name}:0`) : [];
}
const builtinPool = new Map<string, Registration>();
for (const [name, def] of builtinDefinitions) {
  const option = tuple(def) && !!def[1].option;
  const boxed = name === 'playwright' || option || (tuple(def) && !!def[1].box);
  builtinPool.set(name, { name, option, boxed, auto: false, worker: workerFixture(name, def), deps: builtinDependencies(name, def) });
}
function fixtureCycles(pool: Map<string, Registration>, report: (message: string, site: FixtureSite) => void) {
  const path: Registration[] = [];
  const positions = new Map<Registration, number>();
  const visited = new Set<Registration>();
  const roots = [...pool.keys()].sort().map(name => pool.get(name)!);
  let failed = false;
  function cycleAt(start: number, showBoxed: boolean) {
    const cycle = path.slice(start);
    const visible = cycle.filter(r => !r.boxed);
    const chain = [...(showBoxed || !visible.length ? cycle : visible), path[start]];
    const site = cycle.find(r => r.site)?.site;
    if (!site) return;
    const names = chain.map(r => `"${r.name}"`).join(' -> ');
    report(`Fixtures ${names} form a dependency cycle: ${chain.map(registrationLocation).join(' -> ')}`, site);
    failed = true;
  }
  function visit(node: Registration, showBoxed: boolean) {
    if (visited.has(node)) return;
    const start = positions.get(node);
    if (start !== undefined) return cycleAt(start, showBoxed);
    positions.set(node, path.length);
    path.push(node);
    for (const name of node.deps) {
      const dep = name === node.name ? node.base : pool.get(name);
      if (!dep) continue;
      if (node.worker && !dep.worker && node.site) {
        report(`worker fixture "${node.name}" cannot depend on a test fixture "${name}" defined in ${registrationLocation(dep)}.`, node.site);
        failed = true;
      } else visit(dep, showBoxed);
    }
    path.pop();
    positions.delete(node);
    visited.add(node);
  }
  for (const node of roots) if (!node.boxed) visit(node, false);
  if (!failed) for (const node of roots) if (node.boxed) visit(node, true);
}
function configurationError(spec: Spec, configured: string[]) {
  for (const name of configured) {
    const builtin = builtinPool.get(name);
    const layers = spec.definitions.get(name);
    if (!builtin && !layers) continue;
    if (builtin?.option || layers?.some(layer => tuple(layer) && layer[1].option)) continue;
    return `Fixture "${name}" cannot be overridden in the configuration "use" section. Only fixtures registered with { option: true } can be set in the config.`;
  }
}
const pools = new WeakMap<Definitions, Map<string, Registration>>();
function poolValidator(report: (message: string, site: FixtureSite) => void) {
  const invalid = new WeakSet<Function>();
  function parameters(fn: Function, site: ReturnType<typeof caller>) {
    if (invalid.has(fn)) return [];
    try {
      return dependencies(fn, false);
    } catch (error) {
      report(errorOf(error).message, site);
      invalid.add(fn);
      return [];
    }
  }
  function register(pool: Map<string, Registration>, name: string, def: unknown, site: FixtureSite, nested = false) {
    const base = pool.get(name);
    const [fn, flags] = tuple(def) ? def : [def] as const;
    const settings = registrationSettings(base, flags);
    const conflict = base && registrationConflict(base, flags);
    if (base && conflict) {
      report(`Fixture "${name}" has already been registered as a { ${conflict} } fixture defined in ${registrationLocation(base)}.`, site);
      return;
    }
    if (flags?.scope && !['test','worker'].includes(flags.scope)) {
      report(`Fixture "${name}" has unknown { scope: '${flags.scope}' }.`, site);
      return;
    }
    if (nested && settings.worker) {
      report(`Cannot use({ ${name} }) in a describe group, because it forces a new worker.\nMake it top-level in the test file or put in the configuration file.`, site);
      return;
    }
    pool.set(name, {name, site, base, ...settings, deps: factory(fn) ? parameters(fn, site) : []});
  }
  function extendPool(parent: Map<string, Registration>, layers: FixtureList, fallback: FixtureSite) {
    const pool = new Map(parent);
    for (const {name, value, site, nested} of layers) register(pool, name, value, site ?? fallback, nested);
    fixtureCycles(pool, report);
    return pool;
  }
  return (spec: Spec, configured?: string[]) => {
    const site = spec.location;
    spec.register(layers => pools.set(spec.definitions, extendPool(builtinPool, layers, site)));
    const error = configured && configurationError(spec, configured);
    if (error) return error;
    let pool = pools.get(spec.definitions)!;
    overridesFor(spec, layers => { pool = extendPool(pool, layers, site); },
      (fn, location) => parameters(fn, location ?? site));
    for (const name of parameters(spec.body, site)) {
      if (!pool.has(name)) report(`Test has unknown parameter "${name}".`, site);
    }
  };
}
class FixtureLoadError extends Error {}
const validateWorker = poolValidator((message, {file, line, column}) => {
  throw new FixtureLoadError(`${relative(process.cwd(),file)}:${line}:${column}: ${message}`);
});
export function prepareFixtures(spec: Spec, project: string, configured: string[]) {
  try {
    const error = validateWorker(spec, configured);
    if (error) return `project#${project}:1:1: ${error}`;
  } catch (error) {
    if (error instanceof FixtureLoadError) return error.message;
    throw error;
  }
}
export function parameterErrors(files: Map<string, Spec[]>) {
  const errors: Error[] = [];
  const validate = poolValidator((message, { file, line, column }) => {
    const error = Error(message);
    error.stack = `${error}\n    at ${file}:${line}:${column}`;
    errors.push(error);
  });
  for (const specs of files.values()) {
    for (const spec of specs) validate(spec);
  }
  return errors;
}
function overrideFlags(inherited: Flags | undefined, flags: Flags): Flags {
  return { ...flags, scope: flags.scope ?? inherited?.scope, option: flags.option ?? inherited?.option };
}
function optionValue(value: unknown, inherited: Flags | undefined, original: unknown) {
  return value === undefined && inherited?.option && tuple(original) ? original[0] : value;
}
export const fixtureScope = new AsyncLocalStorage<Scope>();
type Cleanup = { name: string; budget?: TimeBudget; site?: FixtureSite; resource?: boolean; dispose: () => Promise<void> };
export class Scope {
  closed = false;
  cache = new Map<string, Provided | null>();
  cleanup: Cleanup[] = [];
  disconnected() {
    for (const [key, entry] of this.cache) {
      const value = entry?.value;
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
  async start(name: string, fn: Factory, args: Values, info: ActiveTest, flags: Flags, budget?: TimeBudget, site?: FixtureSite) {
    this.cache.set(name, { value: null });
    const ready = Promise.withResolvers<Provided>();
    const release = Promise.withResolvers<void>();
    let called = false;
    const setupStep = flags.box === 'self' ? { ...(stepContext.getStore() ?? { id: 0, titles: [] }) } : stepContext.getStore();
    const { config, project, workerIndex, parallelIndex } = info;
    const owner = flags.scope === 'worker' ? { config, project, workerIndex, parallelIndex } : info;
    const runFixture = () =>
      fixtureScope.run(this, () =>
        Promise.resolve().then(() =>
          fn(
            args,
            async (value) => {
              if (called) {
                throw Error('Cannot provide fixture value for the second time');
              }
              called = true;
              ready.resolve({ value });
              await release.promise;
            },
            owner,
          ),
        ),
      );
    const runInStepContext = () =>
      flags.box === 'self' && setupStep ? stepContext.run(setupStep, runFixture) : runFixture();
    const done = flags.box === true ? suppressSteps.run(true, runInStepContext) : runInStepContext();
    done.then(() => ready.reject(Error(`use() was not called in fixture "${name.split(':')[0]}"`)), ready.reject);
    const provided = await ready.promise.catch(error => {
      if (!this.closed) this.cache.set(name, null);
      throw error;
    });
    const dispose = async () => {
      if (setupStep && flags.box !== true) Object.assign(setupStep, stepContext.getStore());
      release.resolve();
      await done;
    };
    if (this.closed) {
      await dispose();
      throw Error('Scope closed');
    }
    const title = flags.title ?? name.split(':')[0];
    this.cleanup.push({
      name: title,
      budget,
      site,
      resource: name === 'context:0' || name === 'request:0',
      dispose: flags.box ? dispose : () => step(`Fixture "${title}"`, 'fixture', dispose, site),
    });
    this.cache.set(name, provided);
    return provided;
  }
  private async dispose(entry: Cleanup, info: ActiveTest, shared: TimeBudget, hook: boolean) {
    const budget = entry.budget ?? (entry.resource && shared.exhausted ? new TimeBudget(info.timeout) : shared);
    if (budget.exhausted) return;
    const previous = info.teardown;
    info.teardown = budget;
    try {
      await budget.run(entry.dispose, ms => {
        if (entry.budget) return `Fixture "${entry.name}" timeout of ${ms}ms exceeded during teardown.`;
        if (hook) return info.timeoutMessage(ms);
        return `Tearing down "${entry.name}" exceeded the test timeout of ${ms}ms.`;
      }, entry.budget ? entry.site : info.hook?.location);
    } finally {
      info.teardown = previous;
    }
  }
  async close(info: ActiveTest, hookBudget?: TimeBudget) {
    this.closed = true;
    const shared = hookBudget ?? info.teardown ?? new TimeBudget(info.timeout);
    let failure: Error | undefined;
    for (const entry of this.cleanup.splice(0).reverse()) {
      try {
        await this.dispose(entry, info, shared, !!hookBudget);
      } catch (error) {
        failure ??= errorOf(error);
        info.record(errorOf(error));
      }
    }
    this.cleanup = [];
    this.cache.clear();
    return failure;
  }
}
export class Fixtures {
  sites = new Map<string, FixtureSite>();
  site(name: string) {
    const site = this.sites.get(name);
    return site ? `${relative(this.info.config.rootDir, site.file)}:${site.line}:${site.column}` : '<builtin>';
  }
  problem(message: string | Error, name?: string) {
    const { file, line, column } = (name && this.sites.get(name)) || this.info;
    const error = typeof message === 'string' ? Error(message) : message;
    error.stack = `${error}\n    at ${file}:${line}:${column}`;
    return error;
  }
  local = new Scope();
  worker: Scope;
  info: ActiveTest;
  definitions: Definitions = new Map();
  options: Use;
  constructor(worker: Scope, info: ActiveTest, definitions: Definitions, configDefaults: Use, overrides: Definitions = new Map()) {
    this.worker = worker;
    this.info = info;
    const settings = [...overrides].map(([name, stack]) => [name, stack.at(-1)]);
    this.options = { ...configDefaults, ...Object.fromEntries(settings.filter(([, value]) => value !== undefined)) };
    const browserOptions: Use = { ...this.options, configDir: info.config.configDir };
    for (const key of browserOnly) {
      if (definitions.has(key) || overrides.get(key)?.at(-1) !== undefined) delete browserOptions[key];
    }
    for (const [name, value] of Object.entries(builtins(browserOptions))) {
      this.definitions.set(name, [this.configured(name, value, [], configDefaults)]);
    }
    this.register(definitions, configDefaults);
    this.register(overrides, {});
  }
  private register(definitions: Definitions, defaults: Use) {
    for (const [name, values] of definitions) {
      const stack = this.definitions.get(name) ?? [];
      const locations = fixtureLocations.get(values);
      for (const [index, value] of values.entries()) {
        const previous = stack.at(-1);
        this.registration(name, value, previous, stack.length, locations?.[index]);
        stack.push(this.configured(name, value, stack, defaults));
      }
      this.definitions.set(name, stack);
    }
  }
  configured(name: string, definition: unknown, stack: unknown[], defaults: Use) {
    const previous = stack.at(-1);
    const inherited = tuple(previous) ? previous[1] : undefined;
    const [value, flags] = tuple(definition)
      ? [definition[0], overrideFlags(inherited, definition[1])]
      : [definition, inherited];
    if (!flags) return value;
    const configured = Object.hasOwn(defaults, name) ? defaults[name] : undefined;
    const declared = tuple(definition) && !!definition[1].option;
    if (declared && configured !== undefined && !(inherited?.option && factory(value))) {
      return [configured, flags];
    }
    return [optionValue(value, inherited, stack[0]), flags];
  }
  registration(name: string, value: unknown, previous: unknown, index: number, site?: FixtureSite) {
    const scope = tuple(previous) ? (previous[1].scope ?? 'test') : 'test';
    const original = this.site(name);
    if (site) {
      this.sites.set(name, site);
      this.sites.set(`${name}:${index}`, site);
    }
    if (index && tuple(value) && value[1].scope !== undefined && value[1].scope !== scope)
      throw this.problem(
        `Fixture "${name}" has already been registered as a { scope: '${scope}' } fixture defined in ${original}.`,
        name,
      );
  }
  layer(name: string, chain: string[]) {
    const defs = this.definitions.get(name);
    if (!defs) {
      const caller = chain.at(-1)?.split(':')[0];
      throw this.problem(`${caller ? `Fixture "${caller}"` : 'Test'} has unknown parameter "${name}".`, caller);
    }
    const parent = chain.at(-1);
    const index = parent?.startsWith(name + ':') ? Number(parent.slice(name.length + 1)) - 1 : defs.length - 1;
    const key = `${name}:${index}`;
    if (index < 0) {
      throw this.problem(`Fixture "${name}" references itself, but does not have a base implementation.`, name);
    }
    if (chain.includes(key)) {
      const cycle = [...chain.slice(chain.indexOf(key)), key].map((k) => k.split(':')[0]);
      throw this.problem(
        `Fixtures ${cycle.map((k) => `"${k}"`).join(' -> ')} form a dependency cycle: ${cycle.map((k) => this.site(k)).join(' -> ')}`,
        name,
      );
    }
    const def = defs[index];
    const scope = tuple(def) ? def[1].scope : undefined;
    if (scope && !['test', 'worker'].includes(scope)) {
      throw Error(`Fixture "${name}" has unknown { scope: '${scope}' }`);
    }
    return { key, def };
  }
  async fallback(name: string, chain: string[], launch: boolean): Promise<Provided | null> {
    const source = await this.resolve(launch ? 'launchOptions' : 'contextOptions', chain, launch);
    if (!source) return null;
    const options = source.value;
    const value: unknown = options && typeof options === 'object' ? Reflect.get(options, name) : undefined;
    if (launch) return { value: name === 'headless' ? value ?? true : value };
    return { value: contextDefault(name, value) };
  }
  async resolve(name: string, chain: string[], workerOnly: boolean): Promise<Provided | null> {
    const { key, def } = this.layer(name, chain);
    const [value, flags] = tuple(def) ? def : [def, {}];
    const worker = flags.scope === 'worker';
    if (workerOnly && !worker) {
      const caller = chain.at(-1)?.split(':')[0];
      throw this.problem(
        `worker fixture "${caller}" cannot depend on a test fixture "${name}" defined in ${this.site(name)}.`,
        caller,
      );
    }
    const scope = worker ? this.worker : this.local;
    const cached = scope.cache.get(key);
    if (cached !== undefined) return cached;
    if (value === fromContext || value === fromLaunch) {
      const fallback = await this.fallback(name, [...chain, key], value === fromLaunch);
      scope.cache.set(key, fallback);
      return fallback;
    }
    if (!factory(value)) return { value };
    const args = await this.args(value, [...chain, key], worker);
    if (!args) {
      scope.cache.set(key, null);
      return null;
    }
    return this.setup(scope, key, value, args.params, flags);
  }
  async setup(scope: Scope, key: string, value: Factory, args: Values, flags: Flags) {
    const name = key.split(':')[0],
      title = flags.title ?? name;
    const timeout = flags.timeout ?? (scope === this.worker ? this.info.project.timeout : undefined);
    const budget = timeout === undefined ? undefined : new TimeBudget(timeout);
    const site = this.sites.get(key);
    const run = () => scope.start(key, value, args, this.info, flags, budget, site);
    const start = () => (flags.box ? run() : step(`Fixture "${title}"`, 'fixture', run, site));
    const previous = this.info.fixture;
    this.info.fixture = title;
    try {
      if (!budget) return await Promise.race([start(), this.info.setupDeadline]);
      return await this.info.independent(start, budget);
    } catch (e) {
      if (budget && e instanceof Deadline) {
        e.message = `Fixture "${title}" timeout of ${e.limit}ms exceeded during setup.`;
        throw this.problem(e, key);
      }
      throw e;
    } finally {
      this.info.fixture = previous;
    }
  }
  async args(fn: Function, chain: string[], worker: boolean) {
    const params: Values = {};
    const names = fixtureDependencies(fn, chain.at(-1));
    let blocked = false;
    for (const name of names) {
      const fixture = await this.resolve(name, chain, worker);
      if (!fixture) blocked = true;
      else Object.defineProperty(params, name, { value: fixture.value, writable: true, enumerable: true, configurable: true });
    }
    return blocked ? null : { params };
  }
  async configureLaunch() {
    if (launchDefaults.has(this.info)) return;
    const args = await this.args(launchSettings, [], true);
    if (args) launchDefaults.set(this.info, launchSettings(args.params));
  }
  async configureContext() {
    const action = (await this.resolve('actionTimeout', [], false))?.value;
    const navigation = (await this.resolve('navigationTimeout', [], false))?.value;
    const attribute = (await this.resolve('testIdAttribute', [], false))?.value;
    const previousAttribute = testIdAttribute();
    if (typeof attribute === 'string') playwright.selectors.setTestIdAttribute(attribute);
    const previous = this.info.contextTimeouts;
    this.local.cleanup.push({
      name: 'context configuration',
      budget: new TimeBudget(0),
      dispose: async () => {
        if (previousAttribute !== undefined) playwright.selectors.setTestIdAttribute(previousAttribute);
        this.info.contextTimeouts = previous;
      },
    });
    this.info.contextTimeouts = {
      action: typeof action === 'number' ? action : 0,
      navigation: typeof navigation === 'number' ? navigation : 0,
    };
  }
  workerOnly(predicate: Body) {
    return dependencies(predicate, false).every(name => {
      const value = this.definitions.get(name)?.at(-1);
      return tuple(value) && value[1].scope === 'worker';
    });
  }
  private prepared = false;
  async prepareTest() {
    if (this.prepared) return;
    await this.auto('worker');
    await this.auto('test');
    this.prepared = true;
  }
  private async auto(scope: 'worker' | 'test' | 'suite') {
    if (scope === 'worker') await this.configureLaunch();
    else await this.configureContext();
    for (const [name, stack] of this.definitions) {
      const value = stack.at(-1);
      if (!tuple(value) || !value[1].auto) continue;
      const flags = value[1];
      if (scope === 'suite' && flags.auto !== 'all-hooks-included') continue;
      if ((flags.scope ?? 'test') === (scope === 'suite' ? 'test' : scope)) await this.resolve(name, [], false);
    }
  }
  async invoke(hook: Hook, kind: NonNullable<ActiveTest['hook']>['kind'], inherited?: Values[]) {
    const { title, location, modifier } = hook;
    this.info.hook = { kind, location, modifier: modifier?.type };
    try {
      return await step(title, 'hook', () => {
        const run = () => this.runHook(hook, kind.endsWith('All'), inherited);
        if (kind === 'afterEach' && this.info.teardown)
          return this.info.teardown.run(run, ms => this.info.timeoutMessage(ms), location);
        return kind === 'beforeEach' ? this.info.beforeEach(run) : run();
      }, location);
    } finally {
      this.info.hook = undefined;
    }
  }
  private async callHook({ body, modifier }: Hook, params: Values) {
    if (!modifier) return body(params, this.info);
    const owner = this.info.hook;
    if (await Reflect.apply(body, undefined, [params]) && this.info.hook === owner && !this.local.closed)
      modifier.apply();
  }
  private async runHook(hook: Hook, worker: boolean, inherited?: Values[]) {
    if (!worker) {
      await this.prepareTest();
      const args = await this.args(hook.body, [], false);
      if (args) return this.callHook(hook, args.params);
      return;
    }
    const hooks = new Fixtures(this.worker, this.info, new Map(), this.options);
    hooks.definitions = this.definitions;
    hooks.sites = this.sites;
    const budget = new TimeBudget(this.info.project.timeout);
    const existing = new Set(this.info.annotations);
    return this.info.independent(async () => {
      await hooks.auto('worker');
      await hooks.auto('suite');
      const args = await hooks.args(hook.body, [], false);
      if (!args) return;
      try {
        return await hooks.callHook(hook, args.params);
      } catch (error) {
        if (!budget.exhausted) throw error;
        this.info.record(error);
      }
    }, budget, () => {
      inherited?.push(...this.info.annotations.filter(a => !existing.has(a)));
      return hooks.local.close(this.info, budget);
    });
  }
}
