import type { BrowserContext as Context } from 'playwright';

const warmups: WeakMap<Context, Map<string, { remaining: number; ready: Promise<void> }>> = new WeakMap();

export async function pinRendererAnchors(context: Context) {
  warmups.set(context, new Map());
  const count = Number(process.env.MILLWRIGHT_RENDERER_LIMIT || 4);
  const missing = Math.max(0, count - context.pages().length);
  await Promise.all(Array.from({ length: missing }, () => context.newPage()));
}

export async function warmNavigation<T>(context: Context, url: string, navigate: () => Promise<T>) {
  const gates = warmups.get(context);
  if (!gates || !/^https?:/.test(url)) {
    return navigate();
  }
  const { origin: key, pathname } = new URL(url);
  if (pathname.startsWith('/api/')) {
    return navigate();
  }
  let gate = gates.get(key);
  if (!gate) {
    gate = { remaining: 3, ready: Promise.resolve() };
    gates.set(key, gate);
  }
  const previous = gate.ready;
  if (!gate.remaining) {
    await previous;
    return navigate();
  }
  const remaining = --gate.remaining;
  let release: () => void = () => {};
  gate.ready = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  const timer = setTimeout(release, 2500);
  try {
    return await navigate();
  } finally {
    clearTimeout(timer);
    if (remaining < 2) {
      await new Promise((resolve) => setTimeout(resolve, remaining ? 100 : 400));
    }
    release();
  }
}
