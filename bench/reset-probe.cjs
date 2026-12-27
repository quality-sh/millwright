// Record overlapping spans, not a sum of awaited times. Only install during
// a focused W=6 run, on the coordinator's in-process Playwright instance.
module.exports = function probeResets(pool) {
  const samples = [];
  const release = pool.release;
  pool.release = async function(slot) {
    if (!slot?.leased) return release.call(this, slot);
    const start = performance.now();
    const sample = { urls: slot.proxy.mutable.size, spans: [] };
    const restore = [];
    function trace(target, method, onResult) {
      const original = target?.[method];
      if (!original) return;
      const own = Object.hasOwn(target, method);
      target[method] = async function(...args) {
        const from = performance.now() - start;
        try {
          const result = await original.apply(this, args);
          onResult?.(result);
          return result;
        } finally {
          sample.spans.push([method === 'send' ? args[0] : method, from, performance.now() - start]);
        }
      };
      restore.push(() => {
        if (own) target[method] = original;
        else delete target[method];
      });
    }
    function pageSpans(page) {
      trace(page, 'close');
      trace(page, 'evaluate');
      trace(page, 'waitForURL');
      trace(page._connection?.toImpl?.(page)?.delegate?._mainFrameSession?._client, 'send');
    }
    slot.context.pages().forEach(pageSpans);
    trace(slot.context, 'newPage', pageSpans);
    // Don't change the identity of newCDPSession on paths that borrow it.
    if (process.env.MILLWRIGHT_V8_IN_PLACE === '0' && sample.urls)
      trace(slot.context, 'newCDPSession', session => {
        trace(session, 'send');
        trace(session, 'detach');
      });
    trace(slot.proxy, 'evict');
    trace(slot.proxy, 'evictInPlace');
    const handle = slot.proxy._handleHttpRequest;
    slot.proxy._handleHttpRequest = function(req, ...args) {
      const from = performance.now() - start;
      try {
        return handle.call(this, req, ...args);
      } finally {
        sample.spans.push([`proxy.${req.method}`, from, performance.now() - start]);
      }
    };
    restore.push(() => { delete slot.proxy._handleHttpRequest; });
    try {
      return await release.call(this, slot);
    } finally {
      sample.total = performance.now() - start;
      sample.alive = slot.alive;
      samples.push(sample);
      for (const undo of restore.reverse()) undo();
    }
  };
  return samples;
};
