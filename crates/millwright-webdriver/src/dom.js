// Executed inside Chromium. A replaced document loses both reference maps.
(slot => {
  const key = 'element-6066-11e4-a52e-4f735466cecf';
  const refs = new Map(), ids = new WeakMap();
  const fail = error => { throw {error}; };
  function ref(el) {
    if (!ids.has(el)) {
      const uid = crypto.getRandomValues(new Uint32Array(4)).join('-');
      ids.set(el, uid);
      refs.set(uid, el);
    }
    return {[key]: ids.get(el)};
  }
  function get(id) {
    const el = refs.get(id);
    if (!el?.isConnected || el.ownerDocument !== document) fail('stale element reference');
    return el;
  }
  function clone(v, input = false) {
    if (!v || typeof v !== 'object') return v ?? null;
    if (input && key in v) return get(v[key]);
    if (v instanceof Element) return ref(v);
    if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection)
      return Array.from(v, x => clone(x, input));
    return Object.fromEntries(Object.entries(v).map(([k,x]) => [k,clone(x,input)]));
  }
  function locate(root, {using, value}) {
    try {
      switch (using) {
        case 'css selector': return [...root.querySelectorAll(value)];
        case 'tag name': return [...root.getElementsByTagName(value)];
        case 'link text':
        case 'partial link text':
          return [...root.querySelectorAll('a')].filter(a => using === 'link text'
            ? a.innerText.trim() === value : a.innerText.includes(value));
        case 'xpath': {
          const r = document.evaluate(value,root,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE);
          return Array.from({length:r.snapshotLength}, (_,i) => {
            const node = r.snapshotItem(i);
            if (!(node instanceof Element)) throw Error();
            return node;
          });
        }
      }
    } catch { fail('invalid selector'); }
    fail('invalid argument');
  }
  async function run(op, b, id, name) {
    const el = id ? get(id) : null;
    if (op === 'element' || op === 'elements') {
      const nodes = locate(el ?? document,b);
      return op === 'elements' ? nodes.map(ref) : nodes.length ? ref(nodes[0]) : null;
    }
    if (op === 'frame') {
      const target = typeof b.id === 'number' ? frames[b.id] : clone(b.id,true)?.contentWindow;
      const i = Array.from(frames).indexOf(target);
      if (i < 0) fail('no such frame');
      return i;
    }
    if (op === 'sync' || op === 'async') {
      const args = clone(b.args,true), fn = new Function(b.script);
      if (op === 'sync') return clone(await fn.apply(window,args));
      return clone(await new Promise((resolve,reject) => {
        Promise.resolve(fn.apply(window,[...args,resolve])).catch(reject);
      }));
    }
    if (op === 'url') return location.href;
    if (op === 'title') return document.title;
    if (op === 'source') return document.documentElement.outerHTML;
    const visible = () => el.checkVisibility({visibilityProperty:true,opacityProperty:true})
      && el.getClientRects().length > 0;
    switch (op) {
      case 'text': return visible() ? (el.innerText ?? el.textContent).trim() : '';
      case 'name': return el.localName;
      case 'selected': return el.matches(':checked');
      case 'enabled': return !el.matches(':disabled');
      case 'displayed': return visible();
      case 'attribute': return el.getAttribute(name);
      case 'property': return clone(el[name]);
      case 'css': return getComputedStyle(el).getPropertyValue(name);
      case 'rect': {
        const {x,y,width,height} = el.getBoundingClientRect();
        return {x:x+scrollX,y:y+scrollY,width,height};
      }
      case 'click':
      case 'clear':
      case 'value': {
        if (!visible() || el.matches(':disabled')) fail('element not interactable');
        el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
        if (op === 'click') {
          const rect = el.getBoundingClientRect();
          let x = rect.x + rect.width/2, y = rect.y + rect.height/2;
          if (!el.contains(document.elementFromPoint(x,y))) fail('element click intercepted');
          for (let w = window; w !== top; w = w.parent) {
            const f = w.frameElement, r = f.getBoundingClientRect();
            x += r.x + f.clientLeft; y += r.y + f.clientTop;
          }
          return {x,y};
        }
        el.focus();
        if (document.activeElement !== el || el.readOnly) fail('element not interactable');
        if (op === 'clear') {
          if (el.isContentEditable) el.textContent = '';
          else if ('value' in el) el.value = '';
          else fail('invalid element state');
          for (const type of ['input','change']) el.dispatchEvent(new Event(type,{bubbles:true}));
        }
        return null;
      }
    }
    fail('unknown command');
  }
  Object.defineProperty(window,slot,{value:async (path,...args) => {
    try {
      if (path.length) {
        const frame = frames[path[0]];
        if (!frame?.[slot]) fail('no such frame');
        return frame[slot](path.slice(1),...args);
      }
      return {value:await run(...args)};
    } catch (e) {
      return {error:e?.error ?? 'javascript error',message:String(e?.message ?? e?.error ?? e)};
    }
  }});
})
