import { selectors as native } from 'playwright-core';
import { active, collection } from './dsl.ts';

const engine = 'millwright_test_id';
const settings = new WeakMap<object, string>();
function owner() {
  return active.getStore() ?? collection.getStore() ?? process.env;
}
export function testIdAttribute() {
  return settings.get(owner());
}
export const selectors: typeof native = {
  register: native.register.bind(native),
  setTestIdAttribute(attribute) {
    settings.set(owner(), attribute);
  },
};

function testIds() {
  function queryAll(root: Document | Element | ShadowRoot, selector: string) {
    const [names, value, flags]: [string[], string, string?] = JSON.parse(decodeURIComponent(selector));
    const pattern = flags === undefined ? undefined : new RegExp(value, flags);
    function matches(element: Element) {
      return names.some(name => {
        const id = element.getAttribute(name);
        if (id === null) return false;
        if (!pattern) return id === value;
        pattern.lastIndex = 0;
        return pattern.test(id);
      });
    }
    const found: Element[] = [];
    function visit(scope: Document | Element | ShadowRoot) {
      const elements = scope.querySelectorAll('*');
      for (const element of elements) if (matches(element)) found.push(element);
      if ('shadowRoot' in scope && scope.shadowRoot) visit(scope.shadowRoot);
      for (const element of elements) if (element.shadowRoot) visit(element.shadowRoot);
    }
    visit(root);
    return found;
  }
  return { queryAll, query: (root: Element, selector: string) => queryAll(root, selector)[0] ?? null };
}

export function registerTestIds() {
  return native.register(engine, testIds, { contentScript: true });
}

export function testIdSelector(attribute: string, id: string | RegExp) {
  const names = attribute.split(',');
  const query = typeof id === 'string' ? [names, id] : [names, id.source, id.flags];
  return `${engine}=${encodeURIComponent(JSON.stringify(query)).replaceAll("'", '%27')}`;
}
