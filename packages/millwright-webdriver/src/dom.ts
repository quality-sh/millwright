import type { Frame } from 'playwright-core';
import { randomUUID } from 'node:crypto';
export const key = 'element-6066-11e4-a52e-4f735466cecf';
export class Fault extends Error {
  constructor(
    public code: string,
    message = code,
  ) {
    super(message);
  }
}
export function fail(code: string, message?: string): never {
  throw new Fault(code, message);
}
export type Body = Record<string, unknown>;
export function text(v: unknown) {
  return typeof v === 'string' ? v : fail('invalid argument');
}
// The document owns its references: replacing a document invalidates all IDs at once.
export class Realm {
  private slot = randomUUID();
  constructor(public frame: Frame) {}
  async handle(id: string) {
    const h = await this.frame.evaluateHandle(
      ({ slot, id }) => {
        const node: Element | undefined = Reflect.get(document, slot)?.refs.get(id);
        return node?.isConnected ? node : null;
      },
      { slot: this.slot, id },
    );
    const element = h.asElement();
    if (!element) {
      await h.dispose();
      fail('stale element reference');
    }
    return element;
  }
  async run(op: string, b: Body, id?: string, name?: string) {
    return this.frame.evaluate(
      async ({ slot, key, op, b, id, name }) => {
        type Registry = { refs: Map<string, Element>; ids: WeakMap<Element, string> };
        if (!Reflect.has(document, slot))
          Object.defineProperty(document, slot, { value: { refs: new Map(), ids: new WeakMap() } });
        const reg: Registry = Reflect.get(document, slot);
        function ref(el: Element) {
          let uid = reg.ids.get(el);
          if (!uid) {
            uid = crypto.getRandomValues(new Uint32Array(4)).join('-');
            reg.ids.set(el, uid);
            reg.refs.set(uid, el);
          }
          return { [key]: uid };
        }
        function get(uid: string) {
          const node = reg.refs.get(uid);
          if (!node?.isConnected) throw Error('WD:stale element reference');
          return node;
        }
        function clone(v: unknown, input = false): unknown {
          if (!v || typeof v !== 'object') return v ?? null;
          if (input && key in v) return get(String(Reflect.get(v, key)));
          if (v instanceof Element) return ref(v);
          if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection)
            return Array.from(v, (x) => clone(x, input));
          return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x, input)]));
        }
        const el = id ? get(id) : undefined;
        if (op === 'element' || op === 'elements') {
          const root = el ?? document,
            v = String(b.value);
          let found: Element[] = [];
          try {
            switch (b.using) {
              case 'css selector':
                found = [...root.querySelectorAll(v)];
                break;
              case 'id':
                found = [...root.querySelectorAll('#' + CSS.escape(v))];
                break;
              case 'tag name':
                found = [...root.getElementsByTagName(v)];
                break;
              case 'link text':
              case 'partial link text':
                found = [...root.querySelectorAll('a')].filter((a) =>
                  b.using === 'link text' ? a.innerText.trim() === v : a.innerText.includes(v),
                );
                break;
              case 'xpath': {
                const r = document.evaluate(v, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE);
                for (let i = 0; i < r.snapshotLength; i++) {
                  const n = r.snapshotItem(i);
                  if (!(n instanceof Element)) throw Error();
                  found.push(n);
                }
                break;
              }
              default:
                throw Error();
            }
          } catch {
            throw Error('WD:invalid selector');
          }
          return op === 'elements' ? found.map(ref) : found.length ? ref(found[0]) : null;
        }
        if (el)
          switch (op) {
            case 'name':
              return el.localName;
            case 'attribute':
              return el.getAttribute(name!);
            case 'property':
              return clone(Reflect.get(el, name!));
            case 'text':
              return el.checkVisibility({ visibilityProperty: true })
                ? ((el as HTMLElement).innerText ?? el.textContent ?? '').trim()
                : '';
            case 'enabled':
              return !el.matches(':disabled');
            case 'selected':
              return el.matches(':checked');
            case 'rect': {
              const r = el.getBoundingClientRect();
              return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
            }
          }
        const args = clone(b.args, true) as unknown[];
        const fn = new Function(String(b.script));
        if (op === 'sync') return clone(await fn.apply(window, args));
        return clone(
          await new Promise((resolve, reject) => {
            const result = fn.apply(window, [...args, resolve]);
            Promise.resolve(result).catch(reject);
          }),
        );
      },
      { slot: this.slot, key, op, b, id, name },
    );
  }
}
