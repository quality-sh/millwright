// Executed inside Chromium. A replaced document loses both reference maps.
(slot => {
  const key = 'element-6066-11e4-a52e-4f735466cecf';
  const shadowKey = 'shadow-6066-11e4-a52e-4f735466cecf';
  const refs = new Map(), ids = new WeakMap();
  let issued = [];
  const fail = error => { throw {error}; };
  function ref(el) {
    const shadow = el instanceof ShadowRoot;
    if (!el.isConnected) fail(shadow ? 'detached shadow root' : 'stale element reference');
    if (!ids.has(el)) {
      const uid = crypto.getRandomValues(new Uint32Array(4)).join('-');
      ids.set(el, uid);
      refs.set(uid, el);
      issued.push([uid,shadow]);
    }
    return {[shadow ? shadowKey : key]: ids.get(el)};
  }
  function get(id, shadow = false) {
    const el = refs.get(id);
    if (!el || (el instanceof ShadowRoot) !== shadow)
      throw {error:shadow ? 'no such shadow root' : 'no such element',missing:id};
    if (!el.isConnected || el.ownerDocument !== document)
      fail(shadow ? 'detached shadow root' : 'stale element reference');
    return el;
  }
  function clone(v, input = false, ancestors = new WeakSet()) {
    if (!v || typeof v !== 'object') return v ?? null;
    if (input && key in v) return get(v[key]);
    if (input && shadowKey in v) return get(v[shadowKey],true);
    if (v instanceof Element || v instanceof ShadowRoot) return ref(v);
    if (ancestors.has(v)) throw new Error('cyclic script result');
    ancestors.add(v);
    try {
      if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection)
        return Array.from(v, x => clone(x, input, ancestors));
      return Object.fromEntries(Object.entries(v).map(([k,x]) => [k,clone(x,input,ancestors)]));
    } finally { ancestors.delete(v); }
  }
  function locate(root, {using, value}) {
    try {
      switch (using) {
        case 'css selector': return [...root.querySelectorAll(value)];
        case 'tag name': return root instanceof ShadowRoot
          ? [...root.querySelectorAll('*')].filter(el => value === '*' || el.localName === value)
          : [...root.getElementsByTagName(value)];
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
  async function run(op, b, id, name, fn) {
    if (op === 'registerShadow') return ref(b);
    const el = id ? get(id, name === 'shadow' && (op === 'element' || op === 'elements')) : null;
    if (op === 'shadow') return el.shadowRoot ? ref(el.shadowRoot) : null;
    if (op === 'active') return ref(document.activeElement || document.documentElement);
    if (op === 'node') return el;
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
      const args = clone(b.args,true);
      if (op === 'sync') return clone(await fn.apply(window,args));
      return clone(await new Promise((resolve,reject) => {
        Promise.resolve(fn.apply(window,[...args,resolve])).catch(reject);
      }));
    }
    if (op === 'url') return location.href;
    if (op === 'viewport') return [innerWidth, innerHeight];
    if (op === 'title') return document.title;
    if (op === 'source') return document.documentElement.outerHTML;
    const visible = (node = el) => {
      if (node.matches('option,optgroup')) {
        const select = node.closest('select');
        return !!select && visible(select);
      }
      // Transparent controls still participate in pointer hit testing.
      const pointer = op === 'click' || op === 'move';
      if (!node.checkVisibility({visibilityProperty:true,opacityProperty:!pointer})) return false;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
      return getComputedStyle(node).overflow !== 'hidden' && [...node.children].some(visible);
    };
    switch (op) {
      case 'text': {
        if (!visible()) return '';
        const text = el.innerText ?? el.textContent;
        if (!el.children.length && getComputedStyle(el).textTransform === 'uppercase')
          return el.textContent.trim().toUpperCase();
        return text.trim().replace(/\t/g,' ').replace(/\u00a0/g,' ');
      }
      case 'tagname':
      case 'name': return el.localName;
      case 'selected': return el.matches('option') ? el.selected : el.matches('input:checked');
      case 'enabled': return !el.matches(':disabled');
      case 'displayed': return visible();
      case 'attribute':
        if (/^(allowfullscreen|async|autofocus|autoplay|checked|controls|default|defer|disabled|formnovalidate|hidden|inert|ismap|itemscope|loop|multiple|muted|nomodule|novalidate|open|playsinline|readonly|required|reversed|selected)$/i.test(name))
          return el.hasAttribute(name) ? 'true' : null;
        return el.getAttribute(name);
      case 'property': return clone(el[name]);
      case 'css': return getComputedStyle(el).getPropertyValue(name);
      case 'clip':
      case 'rect': {
        if (op === 'clip') el.scrollIntoView({block:'nearest',behavior:'instant'});
        let {x,y,width,height} = el.getBoundingClientRect();
        if (op === 'clip') {
          for (let w = window; w !== top; w = w.parent) {
            const f = w.frameElement, r = f.getBoundingClientRect();
            x += r.x + f.clientLeft; y += r.y + f.clientTop;
          }
          return {x:x+top.scrollX,y:y+top.scrollY,width,height,scale:1};
        }
        return {x:x+scrollX,y:y+scrollY,width,height};
      }
      case 'move':
      case 'click':
      case 'clear':
      case 'value': {
        if (op === 'value' && el.matches('input[type=file]')) return {file:true,multiple:el.multiple};
        if (op === 'clear' && (el.readOnly || el.matches(':disabled'))) fail('invalid element state');
        if (!visible() && el !== document.body) fail('element not interactable');
        if (el === document.body && op === 'value') return null;
        if (op === 'click' && el.matches('option')) {
          const select = el.closest('select');
          for (const type of ['mouseover','mousemove','mousedown']) select.dispatchEvent(new MouseEvent(type,{bubbles:true}));
          select.focus();
          if (!el.matches(':disabled') && !select.disabled) {
            const old = el.selected;
            el.selected = !select.multiple || !old;
            if (old !== el.selected)
              for (const type of ['input','change']) select.dispatchEvent(new Event(type,{bubbles:true}));
          }
          for (const type of ['mouseup','click']) select.dispatchEvent(new MouseEvent(type,{bubbles:true}));
          return null;
        }
        el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
        if (op === 'click' || op === 'move') {
          const rect = el.getBoundingClientRect();
          let x = (Math.max(0,rect.left)+Math.min(innerWidth,rect.right))/2;
          let y = (Math.max(0,rect.top)+Math.min(innerHeight,rect.bottom))/2;
          if (op === 'click') {
            for (let node = el; node; node = node.getRootNode().host) {
              if (!node.contains(node.getRootNode().elementFromPoint(x,y))) fail('element click intercepted');
            }
          }
          for (let w = window; w !== top; w = w.parent) {
            const f = w.frameElement, r = f.getBoundingClientRect();
            x += r.x + f.clientLeft; y += r.y + f.clientTop;
          }
          return {x,y};
        }
        if (document.activeElement !== el) {
          el.focus();
          if (op === 'value' && el.selectionEnd != null) el.setSelectionRange(el.value.length,el.value.length);
        }
        if (document.activeElement !== el) fail('element not interactable');
        if (op === 'clear') {
          if (el.isContentEditable) el.textContent = '';
          else if (el.matches('input:not([type=checkbox],[type=radio],[type=submit],[type=button]),textarea')) el.value = '';
          else fail('invalid element state');
          for (const type of ['input','change']) el.dispatchEvent(new Event(type,{bubbles:true}));
          el.blur();
        }
        return null;
      }
    }
    fail('unknown command');
  }
  if (window[slot]) return;
  Object.defineProperty(window,slot,{value:async (path,...args) => {
    try {
      if (path.length) {
        const frame = frames[path[0]];
        if (!frame?.[slot]) fail('no such window');
        return frame[slot](path.slice(1),...args);
      }
      const value = await run(...args);
      return {value,issued};
    } catch (e) {
      return {error:e?.error ?? 'javascript error',missing:e?.missing,message:String(e?.message ?? e?.error ?? e)};
    } finally { issued = []; }
  }});
})
