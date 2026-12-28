import { createRequire } from 'node:module';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type CDPSession,
  type LaunchOptions,
} from 'playwright-core';
const require = createRequire(import.meta.url);
// Narrow boundary to Millwright's untyped internal modules.
const {
  experimentArgs,
}: { experimentArgs: (a: string[], arm: string) => string[] } = require('millwright/src/browserPool.mjs');
const {
  sharedBrowserPool: roots,
}: {
  sharedBrowserPool: {
    acquire(api: unknown, name: string, index: number, options: LaunchOptions): Promise<Browser>;
    closeAll(): Promise<void>;
  };
} = require('millwright/src/asyncContext.js');
const {
  warmContextPool: warm,
}: {
  warmContextPool: {
    takeOrCreate(
      root: Browser,
      options: object,
      page: boolean,
    ): Promise<BrowserContext & { __bwWarmPage?: Page }>;
    drainAll(): Promise<void>;
  };
} = require('millwright/src/warmPool.js');
const {
  PackedRendererPool,
}: {
  PackedRendererPool: new () => {
    acquire(
      root: Browser,
      name: string,
      options: object,
      video: boolean,
      trace: boolean,
      info: object,
    ): Promise<BrowserContext | null>;
    closeAll(): Promise<void>;
  };
} = require('millwright/src/packedRendererPool.js');
interface Paint {
  start(): void;
  stop(): void;
  noteActivity(): void;
  withPaint<T>(fn: () => Promise<T>): Promise<T>;
}
const {
  LazyPaintDriver,
}: {
  LazyPaintDriver: new (client: CDPSession, page: Page) => Paint;
} = require('millwright/src/lazyPaintDriver.js');
export type Mode = 'pool' | 'packed' | 'fresh';
// Merge after Millwright adds packed code-cache switches: Chromium uses the last value.
function combo(o: LaunchOptions) {
  return { ...o, args: experimentArgs(o.args ?? [], 'chromium-combo') };
}
const api = {
  chromium: {
    launch: (o: LaunchOptions) => chromium.launch(combo(o)),
    launchPersistentContext: (dir: string, o: LaunchOptions) =>
      chromium.launchPersistentContext(dir, combo(o)),
  },
};
export function engine(mode: Mode, baseURL?: string) {
  const pack = mode === 'packed' ? '1' : '0';
  if (pack === '1' && !baseURL) throw Error('Set BASE_URL for packed mode');
  Object.assign(process.env, {
    MILLWRIGHT_PACK_RENDERERS: pack,
    MILLWRIGHT_PACK_ORIGIN_MODE: 'rewrite',
    MILLWRIGHT_PACK_V8CC: pack,
    MILLWRIGHT_PACK_ZERO_CHURN: pack,
    MILLWRIGHT_RENDERER_LIMIT: '4',
    MILLWRIGHT_ASSET_CACHE: '1',
    MILLWRIGHT_LAZY_PAINT: '1',
  });
  const packed = new PackedRendererPool();
  return {
    async acquire(id: string) {
      const fresh = mode === 'fresh';
      const root = fresh
        ? await chromium.launch({ executablePath: process.env.CHROME_BIN })
        : await roots.acquire(api, 'chromium', 0, {});
      let context: BrowserContext | undefined, paint: Paint | undefined;
      async function close() {
        paint?.stop();
        if (fresh) await root.close();
        else await context?.close();
      }
      try {
        if (fresh) context = await root.newContext();
        else if (mode === 'pool') context = await warm.takeOrCreate(root, {}, true);
        else
          context =
            (await packed.acquire(root, 'chromium', { baseURL }, false, false, {
              file: 'webdriver',
              title: id,
            })) ?? undefined;
        if (!context) throw Error('Ineligible packed session');
        const page =
          (context as BrowserContext & { __bwWarmPage?: Page }).__bwWarmPage ?? (await context.newPage());
        const physical = mode === 'packed' ? root.contexts()[0] : context;
        if (mode === 'packed' && root.contexts().length !== 1)
          throw Error('Expected persistent packed profile');
        if (!fresh) {
          paint = new LazyPaintDriver(await physical.newCDPSession(page), page);
          paint.start();
        }
        return { page, context, physical, paint, close, version: root.version(), packed: mode === 'packed' };
      } catch (e) {
        await close();
        throw e;
      }
    },
    async close() {
      await warm.drainAll();
      await packed.closeAll();
      await roots.closeAll();
    },
  };
}
export type Lease = Awaited<ReturnType<ReturnType<typeof engine>['acquire']>>;
