import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { engine, type Mode } from './engine.js';
import { Session, object } from './session.js';
import { fail, Fault, type Body } from './dom.js';
function negotiate(b: Body) {
  const caps = object(b.capabilities),
    always = object(caps.alwaysMatch ?? {}),
    first = caps.firstMatch ?? [{}];
  if (!Array.isArray(first) || !first.length) fail('invalid argument');
  for (const entry of first) {
    const extra = object(entry);
    if (Object.keys(extra).some((k) => k in always)) fail('invalid argument');
    const c = { ...always, ...extra };
    if (
      (c.browserName && c.browserName !== 'chrome') ||
      c.acceptInsecureCerts ||
      c.webSocketUrl ||
      (c.pageLoadStrategy && c.pageLoadStrategy !== 'normal') ||
      (c.platformName && c.platformName !== process.platform) ||
      (c.proxy && Object.keys(object(c.proxy)).length)
    )
      continue;
    const opts = object(c['goog:chromeOptions'] ?? {});
    if (Object.values(opts).some((v) => !Array.isArray(v) || v.length)) continue;
    return object(c.timeouts ?? {});
  }
  fail('session not created');
}
function errorCode(e: unknown) {
  if (e instanceof Fault) return e.code;
  const message = String(e);
  return (
    message.match(/WD:(stale element reference|invalid selector|script timeout)/)?.[1] ??
    (/TimeoutError/.test(message)
      ? 'timeout'
      : /not attached/.test(message)
        ? 'stale element reference'
        : 'unknown error')
  );
}
export async function start(port = 4444, mode: Mode = 'pool', baseURL?: string) {
  const pool = engine(mode, baseURL),
    sessions = new Map<string, Session>();
  async function route(method: string, path: string, b: Body) {
    if (method === 'GET' && path === '/status') return { ready: true, message: 'Millwright Classic' };
    if (method === 'POST' && path === '/session') {
      const timeouts = negotiate(b);
      const id = randomUUID();
      const lease = await pool.acquire(id);
      const s = new Session(id, lease);
      try {
        s.setTimeouts(timeouts);
      } catch (e) {
        await lease.close();
        throw e;
      }
      sessions.set(id, s);
      return {
        sessionId: id,
        capabilities: {
          browserName: 'chrome',
          browserVersion: lease.version,
          platformName: process.platform,
          acceptInsecureCerts: false,
          pageLoadStrategy: 'normal',
          setWindowRect: true,
          timeouts: s.timeouts,
          proxy: {},
        },
      };
    }
    const [, prefix, id, ...rest] = path.split('/');
    if (prefix !== 'session') fail('unknown command');
    const s = sessions.get(id) ?? fail('invalid session id');
    const result = s.queue.then(async () => {
      if (!sessions.has(id)) fail('invalid session id');
      if (method === 'DELETE' && (!rest.length || rest.join('/') === 'window')) {
        sessions.delete(id);
        await s.lease.close();
        return rest.length ? [] : null;
      }
      return s.command(method, rest.map(decodeURIComponent).join('/'), b);
    });
    s.queue = result.catch(() => {});
    return result;
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8e6) fail('invalid argument');
      }
      let body: Body;
      try {
        body = object(JSON.parse(raw || '{}'));
      } catch {
        fail('invalid argument');
      }
      const value = await route(req.method!, req.url!.split('?')[0], body);
      res.end(JSON.stringify({ value: value ?? null }));
    } catch (e) {
      const error = errorCode(e);
      res.statusCode = /^(no such|invalid session|unknown command|stale)/.test(error)
        ? 404
        : /^(invalid|element)/.test(error)
          ? 400
          : 500;
      res.end(
        JSON.stringify({
          value: { error, message: e instanceof Error ? e.message : String(e), stacktrace: '' },
        }),
      );
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('missing port');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...sessions.values()].map((s) => s.lease.close()));
      await pool.close();
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await start(
    Number(process.env.PORT ?? 4444),
    process.argv.includes('--pack-renderers') ? 'packed' : 'pool',
    process.env.BASE_URL,
  );
  console.log(s.url);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => s.close());
}
