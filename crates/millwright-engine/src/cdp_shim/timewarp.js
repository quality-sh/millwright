(() => {
  const factor = FACTOR;
  const installed = Symbol.for('millwright.timewarp');
  if (globalThis[installed]) return;
  globalThis[installed] = true;
  const Original = Date;
  const start = Original.now();
  const now = () => Math.floor(start + (Original.now() - start) * factor);
  const perf = performance.now.bind(performance);
  const base = perf();
  performance.now = () => base + (perf() - base) * factor;
  globalThis.Date = new Proxy(Original, {
    apply: () => new Original(now()).toString(),
    construct: (target, args, type) => Reflect.construct(target, args.length ? args : [now()], type),
    get: (target, key) => key === 'now' ? now : target[key],
  });
  for (const name of ['setTimeout', 'setInterval']) {
    const timer = globalThis[name].bind(globalThis);
    globalThis[name] = (fn, ms, ...args) => timer(fn, ms <= 15000 ? ms / factor : ms, ...args);
  }
})();
