import { setTimeout as delay } from 'node:timers/promises';
import type { Lease } from './engine.js';
import { Realm, fail, key, text, type Body } from './dom.js';

const keys: Record<string, string> = {
  '\uE003': 'Backspace',
  '\uE004': 'Tab',
  '\uE006': 'Enter',
  '\uE007': 'Enter',
  '\uE008': 'Shift',
  '\uE009': 'Control',
  '\uE00A': 'Alt',
  '\uE00C': 'Escape',
  '\uE00D': 'Space',
  '\uE012': 'ArrowLeft',
  '\uE013': 'ArrowUp',
  '\uE014': 'ArrowRight',
  '\uE015': 'ArrowDown',
  '\uE017': 'Delete',
  '\uE03D': 'Meta',
};
function number(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : fail('invalid argument');
}
export function object(v: unknown): Body {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('invalid argument');
  return v as Body;
}
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : fail('invalid argument');
}
export class Session {
  readonly realm: Realm;
  readonly timeouts = { implicit: 0, pageLoad: 300000, script: 30000 };
  private held = new Set<string>();
  private mouseDown = false;
  queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly id: string,
    readonly lease: Lease,
  ) {
    this.realm = new Realm(lease.page.mainFrame());
  }
  setTimeouts(b: Body) {
    const next = { ...this.timeouts };
    for (const [k, v] of Object.entries(b)) {
      if (!Object.hasOwn(next, k)) fail('invalid argument');
      next[k as keyof typeof next] = number(v);
    }
    Object.assign(this.timeouts, next);
  }
  async command(method: string, path: string, b: Body) {
    const { page, paint } = this.lease;
    if (page.isClosed()) fail('invalid session id');
    paint?.noteActivity();
    const nav = { timeout: this.timeouts.pageLoad || 1 };
    const main = page.mainFrame();
    const cmd = method + ' ' + path;
    switch (cmd) {
      case 'GET title':
        return page.title();
      case 'GET url':
        return page.url();
      case 'POST url':
      case 'POST back':
      case 'POST forward':
      case 'POST refresh': {
        this.realm.frame = main;
        if (path === 'url') {
          const url = text(b.url);
          if (!URL.canParse(url)) fail('invalid argument');
          await page.goto(url, nav);
        } else if (path === 'refresh') await page.reload(nav);
        else if (path === 'back') await page.goBack(nav);
        else await page.goForward(nav);
        return;
      }
      case 'GET window':
        return this.id;
      case 'GET window/handles':
        return [this.id];
      case 'POST window':
        if (b.handle !== this.id) fail('no such window');
        this.realm.frame = main;
        return;
      case 'POST window/rect':
      case 'GET window/rect': {
        const size = page.viewportSize()!;
        if (method === 'POST')
          await page.setViewportSize({
            width: number(b.width ?? size.width),
            height: number(b.height ?? size.height),
          });
        return { x: 0, y: 0, ...page.viewportSize() };
      }
      case 'POST timeouts':
        return this.setTimeouts(b);
      case 'GET timeouts':
        return this.timeouts;
      case 'GET screenshot': {
        const snap = () => page.screenshot({ type: 'png' });
        return (await (paint ? paint.withPaint(snap) : snap())).toString('base64');
      }
      case 'POST frame/parent':
        this.realm.frame = this.realm.frame.parentFrame() ?? main;
        return;
      case 'POST frame': {
        if (b.id === null) {
          this.realm.frame = main;
          return;
        }
        if (typeof b.id === 'number') {
          this.realm.frame = this.realm.frame.childFrames()[number(b.id)] ?? fail('no such frame');
          return;
        }
        const h = await this.realm.handle(text(object(b.id)[key]));
        try {
          this.realm.frame = (await h.contentFrame()) ?? fail('no such frame');
        } finally {
          await h.dispose();
        }
        return;
      }
      case 'POST execute/sync':
      case 'POST execute/async': {
        text(b.script);
        list(b.args);
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            this.realm.run(path.slice(8), b),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('WD:script timeout')), this.timeouts.script);
            }),
          ]);
        } catch (e) {
          if (String(e).includes('WD:')) throw e;
          fail('javascript error', String(e));
        } finally {
          clearTimeout(timer);
        }
      }
      case 'DELETE actions':
      case 'POST actions':
        return this.actions(method === 'DELETE' ? null : list(b.actions));
    }
    const [route, id, op, name] = path.split('/');
    if (route === 'cookie') return this.cookies(method, id, b);
    if (method === 'POST' && ['element', 'elements'].includes(op ?? path)) {
      text(b.using);
      text(b.value);
      const end = Date.now() + this.timeouts.implicit;
      for (;;) {
        const found = await this.realm.run(op ?? path, b, id);
        if (found && (!Array.isArray(found) || found.length)) return found;
        if (Date.now() >= end) return found ?? fail('no such element');
        await delay(40);
      }
    }
    if (route !== 'element' || !id) fail('unknown command');
    if (
      method === 'GET' &&
      ['name', 'attribute', 'property', 'text', 'enabled', 'selected', 'rect'].includes(op)
    )
      return this.realm.run(op, b, id, name);
    const h = await this.realm.handle(id);
    try {
      switch (method + ' ' + op) {
        case 'GET displayed':
          return await h.isVisible();
        case 'POST click':
          return await h.click({ timeout: Math.min(30000, nav.timeout) });
        case 'POST clear':
          return await h.fill('', { timeout: 30000 });
        case 'POST value': {
          if (await h.evaluate((e) => e.matches('input[type=file]'))) fail('unsupported operation');
          await h.focus();
          const held = new Set<string>();
          const release = async () => {
            for (const k of held) await page.keyboard.up(k);
            held.clear();
          };
          try {
            for (const ch of text(b.text)) {
              const k = keys[ch];
              if (ch === '\uE000') await release();
              else if (['Shift', 'Control', 'Alt', 'Meta'].includes(k)) {
                await page.keyboard.down(k);
                held.add(k);
              } else if (k) await page.keyboard.press(k);
              else await page.keyboard.type(ch);
            }
          } finally {
            await release();
          }
          return;
        }
        default:
          fail('unknown command');
      }
    } finally {
      await h.dispose();
    }
  }
  private async actions(sources: unknown[] | null) {
    const { keyboard, mouse } = this.lease.page;
    if (!sources) {
      for (const k of this.held) await keyboard.up(k);
      this.held.clear();
      if (this.mouseDown) await mouse.up();
      this.mouseDown = false;
      return;
    }
    const sets = sources.map((s) => list(object(s).actions));
    for (let i = 0; i < Math.max(0, ...sets.map((a) => a.length)); i++) {
      let pause = 0;
      for (const actions of sets) {
        if (i >= actions.length) continue;
        const a = object(actions[i]);
        switch (a.type) {
          case 'pause':
            pause = Math.max(pause, number(a.duration ?? 0));
            break;
          case 'keyDown':
          case 'keyUp': {
            const v = text(a.value),
              k = keys[v] ?? v;
            if (a.type === 'keyDown') {
              await keyboard.down(k);
              this.held.add(k);
            } else {
              await keyboard.up(k);
              this.held.delete(k);
            }
            break;
          }
          case 'pointerMove':
            if (a.origin && a.origin !== 'viewport') fail('unsupported operation');
            await mouse.move(number(a.x), number(a.y));
            break;
          case 'pointerDown':
          case 'pointerUp':
            if (a.button !== 0) fail('unsupported operation');
            this.mouseDown = a.type === 'pointerDown';
            if (this.mouseDown) await mouse.down();
            else await mouse.up();
            break;
          default:
            fail('unsupported operation');
        }
      }
      if (pause) await delay(pause);
    }
  }
  private async cookies(method: string, name?: string, b?: Body) {
    const { context, physical, page, packed } = this.lease;
    const url = new URL(page.url());
    if (!/^https?:$/.test(url.protocol)) fail('invalid cookie domain');
    if (method === 'POST') {
      const c = object(b?.cookie);
      const domain = text(c.domain ?? url.hostname);
      if (domain.replace(/^\./, '') !== url.hostname) fail('invalid cookie domain');
      await context.addCookies([
        {
          name: text(c.name),
          value: text(c.value),
          path: text(c.path ?? '/'),
          domain,
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          expires: c.expiry === undefined ? -1 : number(c.expiry),
          sameSite: c.sameSite as 'Strict' | 'None' | 'Lax' | undefined,
        },
      ]);
      return;
    }
    const cookies = (await context.cookies(url.href)).filter((c) => !name || c.name === name);
    if (method === 'DELETE') {
      for (const { name, domain, path } of cookies) await physical.clearCookies({ name, domain, path });
      return;
    }
    const result = cookies.map(({ expires, domain, ...c }) => ({
      ...c,
      domain: packed ? url.hostname : domain,
      ...(expires >= 0 ? { expiry: Math.floor(expires) } : {}),
    }));
    return name ? (result[0] ?? fail('no such cookie')) : result;
  }
}
