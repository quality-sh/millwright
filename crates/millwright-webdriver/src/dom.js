((slot, handle) => {
  const windowKey = 'window-fcc6-11e5-b4f8-330a88ab9d7f';
  const frameKey = 'frame-075b-4da1-b6ba-e579c2d3230a';
  const windows = new Map([[handle, top]]);
  const NativePromise = Promise;
  const parse = JSON.parse;
  const AsyncFunction = (async function(){}).constructor;
  const apply = Reflect.apply;
  const arrayMap = Array.prototype.map;
  const arrayPush = Array.prototype.push;
  const ownKeys = Object.keys;
  const define = Object.defineProperty;
  const nativeWindow = Object.getOwnPropertyDescriptor(window,'window').get;
  function isWindow(value) {
    try { return apply(nativeWindow,value,[]) === value; }
    catch { return false; }
  }
  const pending = new Map();
  const key = 'element-6066-11e4-a52e-4f735466cecf';
  const shadowKey = 'shadow-6066-11e4-a52e-4f735466cecf';
  const refs = new Map(), ids = new WeakMap();
  let issued = [];
  const fail = error => { throw {error}; };
  function ref(el) {
    const shadow = el instanceof ShadowRoot;
    if (!el.isConnected) fail(shadow ? 'detached shadow root' : 'stale element reference');
    if (!ids.has(el) || !refs.has(ids.get(el))) {
      const uid = crypto.getRandomValues(new Uint32Array(4)).join('-');
      ids.set(el, uid);
      if (refs.size >= 8192) refs.delete(refs.keys().next().value);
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
    if (v === document.all) return Array.from(v, ref);
    if (typeof v === 'symbol' || typeof v === 'bigint') return null;
    if (!v || (typeof v !== 'object' && typeof v !== 'function')) return v ?? null;
    if (input && key in v) return get(v[key]);
    if (input && shadowKey in v) return get(v[shadowKey],true);
    if (input && (windowKey in v || frameKey in v)) {
      const frame = frameKey in v;
      const target = windows.get(v[frame ? frameKey : windowKey]);
      if (!target || target.closed || frame !== (target !== target.top)) fail(frame ? 'no such frame' : 'no such window');
      return target;
    }
    if (!input && isWindow(v)) {
      if (v.closed) fail('no such window');
      if (!ids.has(v) || !windows.has(ids.get(v))) {
        const id = v === top ? handle : crypto.getRandomValues(new Uint32Array(4)).join('-');
        ids.set(v,id);
        if (windows.size >= 512) windows.delete(windows.keys().next().value);
        windows.set(id,v);
        if (v !== top) pending.set(id,v);
      }
      return {[v === v.top ? windowKey : frameKey]:ids.get(v)};
    }
    if (v instanceof File) return {name:v.name,size:v.size,type:v.type,lastModified:v.lastModified};
    if (v instanceof Element || v instanceof ShadowRoot) return ref(v);
    if (ancestors.has(v)) throw new Error('cyclic script result');
    ancestors.add(v);
    try {
      if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection ||
          v instanceof DOMTokenList || v instanceof FileList || Object.prototype.toString.call(v) === '[object Arguments]')
        return apply(arrayMap, v, [x => clone(x, input, ancestors)]);
      if (!input && Object.prototype.hasOwnProperty.call(v, 'toJSON') && typeof v.toJSON === 'function') return clone(v.toJSON(), false, ancestors);
      const result = {}, keys = ownKeys(v);
      for (let i = 0; i < keys.length; ++i) {
        const k = keys[i];
        define(result, k, {value:clone(v[k],input,ancestors),enumerable:true,writable:true,configurable:true});
      }
      return result;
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
    if (op === 'active') {
      if (!document.activeElement) fail('no such element');
      return ref(document.activeElement);
    }
    if (op === 'node') return el;
    if (op === 'element' || op === 'elements') {
      const nodes = locate(el ?? document,b);
      return op === 'elements' ? nodes.map(ref) : nodes.length ? ref(nodes[0]) : null;
    }
    if (op === 'frame') {
      const owner = typeof b.id === 'number'
        ? [...document.querySelectorAll('iframe,frame')].find(f => f.contentWindow && f.contentWindow === frames[b.id])
        : clone(b.id,true);
      if (!owner?.matches('iframe,frame') || !owner.contentWindow) fail('no such frame');
      return ref(owner);
    }
    if (op === 'sync' || op === 'async') {
      const args = clone(b.args,true);
      if (op === 'sync') return clone(await fn.apply(window,args));
      return clone(await new NativePromise((resolve,reject) => {
        apply(arrayPush,args,[resolve]);
        NativePromise.resolve(apply(fn,window,args)).catch(reject);
      }));
    }
    if (op === 'origin') return location.origin;
    if (op === 'url' || op === 'documentUrl') return location.href;
    if (op === 'viewport') return [innerWidth, innerHeight];
    if (op === 'title') return document.title;
    if (op === 'source') return document.documentElement.outerHTML;
    const visible = (node = el) => {
      if (node.matches('option,optgroup')) {
        const select = node.closest('select');
        return !!select && visible(select);
      }
      const pointer = op === 'click' || op === 'move' || op === 'value' || op === 'clear';
      if (!node.checkVisibility({visibilityProperty:true,opacityProperty:!pointer})) return false;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
      return getComputedStyle(node).overflow !== 'hidden' && [...node.children].some(visible);
    };
    switch (op) {
      case 'text': {
        if (!visible()) return '';
        const rendered = node => {
          if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.assignedSlot ?? node.parentElement;
            const transform = parent && getComputedStyle(parent).textTransform;
            if (transform === 'uppercase') return node.data.toUpperCase();
            if (transform === 'lowercase') return node.data.toLowerCase();
            if (transform === 'capitalize') return node.data.replace(/(^|[^\p{L}\p{N}_])\p{L}/gu, part => part.toUpperCase());
            return node.data;
          }
          if (node.nodeType !== Node.ELEMENT_NODE || getComputedStyle(node).display === 'none') return '';
          const children = node instanceof HTMLSlotElement ? node.assignedNodes({flatten:true}) : (node.shadowRoot ?? node).childNodes;
          return Array.from(children,rendered).join('');
        };
        const text = el.shadowRoot ? rendered(el) : el.innerText ?? el.textContent;
        return text.trim().replace(/\t/g,' ').replace(/\u00a0/g,' ');
      }
      case 'tagname':
      case 'name': return el.prefix ? `${el.prefix}:${el.localName}` : el.localName;
      case 'selected': return el.matches('option') ? el.selected : el.matches('input:checked');
      case 'enabled': return ['text/html','application/xhtml+xml'].includes(document.contentType) && !el.matches(':disabled');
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
          return {x:x+(window===top?scrollX:0),y:y+(window===top?scrollY:0),width,height,scale:1};
        }
        return {x:x+scrollX,y:y+scrollY,width,height};
      }
      case 'move':
      case 'click':
      case 'clear':
      case 'value': {
        if (op === 'value' && el.matches('input[type=file]')) {
          if (el.matches(':disabled') || (b.strict && !visible())) fail('element not interactable');
          if (b.strict) el.focus();
          return {file:true,multiple:el.multiple};
        }
        if (op === 'click' && el.matches('input[type=file]')) fail('invalid argument');
        if (op === 'clear') {
          const editable = el.isContentEditable || el.matches('textarea,input:not([type=checkbox],[type=radio],[type=hidden],[type=image],[type=reset],[type=button],[type=submit])');
          if (!editable || el.readOnly || el.matches(':disabled')) fail('invalid element state');
        }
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
        const box = el.getBoundingClientRect();
        if ((op !== 'click' && op !== 'move') || box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight)
          el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
        const first = el.getClientRects()[0];
        const rect = first?.width && first.height ? first : el.getBoundingClientRect();
        if ((op === 'click' || op === 'clear') &&
            (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight))
          fail('element not interactable');
        if (op === 'clear' && el.matches('input,textarea') && el.value === '' && !el.validity.badInput) return null;
        if (op === 'click' || op === 'move') {
          let x = (Math.max(0,rect.left)+Math.min(innerWidth,rect.right))/2;
          let y = (Math.max(0,rect.top)+Math.min(innerHeight,rect.bottom))/2;
          if (op === 'click') {
            x = Math.floor(x);
            y = Math.floor(y);
            for (let parent = el.parentElement; parent; parent = parent.parentElement) {
              if (['absolute','fixed'].includes(getComputedStyle(el).position) && (!el.offsetParent || !parent.contains(el.offsetParent))) continue;
              const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
              if ((['hidden','clip'].includes(style.overflowX) && (rect.right <= bounds.left || rect.left >= bounds.right)) ||
                  (['hidden','clip'].includes(style.overflowY) && (rect.bottom <= bounds.top || rect.top >= bounds.bottom)))
                fail('element not interactable');
            }
            for (let node = el; node; node = node.getRootNode().host) {
              if (!node.contains(node.getRootNode().elementFromPoint(x,y))) fail('element click intercepted');
            }
          }
          return {x,y};
        }
        if (document.activeElement !== el) {
          el.focus();
          if (op === 'value' && el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
          }
          if (op === 'value' && el.selectionEnd != null) el.setSelectionRange(el.value.length,el.value.length);
        }
        if (document.activeElement !== el) fail('element not interactable');
        if (op === 'clear') {
          if (el.isContentEditable) el.textContent = '';
          else el.value = '';
          if (!el.isContentEditable) for (const type of ['input','change']) el.dispatchEvent(new Event(type,{bubbles:true}));
          el.blur();
        }
        return null;
      }
    }
    fail('unknown command');
  }
  if (window[slot]) return;
  const dispatch = async (...args) => {
    try {
      const value = await apply(run, null, args);
      return {value,issued,contexts:Array.from(pending.keys())};
    } catch (e) {
      return {error:e?.error ?? 'javascript error',missing:e?.missing,message:String(e?.message ?? e?.error ?? e)};
    } finally { issued = []; pending.clear(); }
  };
  dispatch.command = (op, body, id, name) => {
    const params = parse(body);
    const script = op === 'sync' || op === 'async' ? new AsyncFunction(params.script) : undefined;
    return dispatch(op, params, id, name, script);
  };
  dispatch.context = token => windows.get(token);
  dispatch.bindContext = (token,id) => {
    const target = windows.get(token);
    if (!target) return;
    ids.set(target,id);
    windows.set(id,target);
    windows.delete(token);

  };
  define(window,slot,{value:dispatch});
})
